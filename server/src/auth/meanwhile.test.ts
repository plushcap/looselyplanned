import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TOTP } from 'otpauth';
import { registry } from '../actions/registry.ts';
import { runAction } from '../core/action.ts';
import type { Ctx } from '../core/context.ts';
import { db, withAuth } from '../db/db.ts';
import { approveRequest, registerClient } from '../mcp/oauth.ts';
import { PASSWORD, addMember, addPasskey, freshHousehold, inviteToken, joined } from '../test/helpers.ts';
import * as auth from './service.ts';

/** Runs once what someone gave has been found right, and before their session opens. */
let between: (() => Promise<unknown>) | null = null;
const now = async <T>(answer: T): Promise<T> => {
  const then = between;
  between = null;
  await then?.();
  return answer;
};
vi.mock('../core/crypto.ts', async (original) => {
  const real = await original<typeof import('../core/crypto.ts')>();
  return {
    ...real,
    verifyPassword: async (...a: Parameters<typeof real.verifyPassword>) => now(await real.verifyPassword(...a)),
  };
});
// No authenticator here: what is tested is what comes after its answer was checked.
vi.mock('@simplewebauthn/server', async (original) => ({
  ...(await original<object>()),
  verifyAuthenticationResponse: () => now({ verified: true, authenticationInfo: { newCounter: 1 } }),
  verifyRegistrationResponse: () =>
    now({ verified: true, registrationInfo: { credential: { id: 'new', publicKey: new Uint8Array(1), counter: 0 } } }),
}));

let owner: Ctx;
beforeAll(async () => {
  ({ owner } = await freshHousehold());
});
afterEach(() => {
  between = null;
});
const run = (who: Ctx, name: string, input: unknown) => runAction(registry, who, name, input);
const ctxOf = async (s: auth.NewSession) => (await auth.ctxForSession(auth.sessionCookie(s.token)))?.ctx;
const join = async (name: string, role: 'adult' | 'teen') => (await joined(owner, name, role)).who;
const openSessions = (who: Ctx) =>
  withAuth(() =>
    db()
      .selectFrom('sessions')
      .select('id')
      .where('memberId', '=', who.memberId)
      .where('revokedAt', 'is', null)
      .execute(),
  );
const tries = (who: Ctx) =>
  withAuth(() =>
    db()
      .selectFrom('credentials')
      .select(['failedAttempts', 'wrongCodes'])
      .where('memberId', '=', who.memberId)
      .executeTakeFirstOrThrow(),
  );
/** Ends it in a transaction still open when what is under way goes on, and closed a little later. */
const ending = (end: () => Promise<unknown>) => async () => {
  let ended = () => {};
  const first = new Promise<void>((r) => (ended = r));
  void withAuth(async () => {
    await end();
    ended();
    await new Promise((r) => setTimeout(r, 700));
  });
  await first;
};

describe('a sign-in that is ended while it is checked', () => {
  it('opens no session with a password, a passkey or a PIN', async () => {
    const teen = await join('Tess', 'teen'),
      kid = await addMember(owner, 'Kit', 'kid');
    await auth.setKidPin(owner, kid.memberId, '402917');
    const tablet = await auth.approveDevice(owner, 'Tablet');
    await addPasskey(teen, 'tess');
    const withPasskey = async () =>
      auth.signInWithPasskey({
        challengeId: (await auth.passkeySignInOptions()).challengeId,
        response: { id: 'tess' } as never,
      });
    const ways = [
      [kid, () => auth.signInWithPin(tablet, kid.memberId, '402917')],
      [teen, withPasskey],
      [teen, () => auth.signInWithPassword({ username: 'tess', password: PASSWORD })],
    ] as const;
    for (const [who, signIn] of ways) {
      expect(await ctxOf(await signIn())).toBeTruthy();
      between = ending(() => auth.endAccess(who.memberId, false));
      await expect(signIn()).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
      expect(await openSessions(who)).toEqual([]);
      if (who === teen) {
        await auth.acceptInvite({ token: await inviteToken(owner, teen, true), username: 'tess', password: PASSWORD });
        await addPasskey(teen, 'tess');
      }
    }
  });
  it('takes no wrong code into the account of a password changed meanwhile', async () => {
    const teen = await join('Una', 'teen');
    const { secret } = await auth.startTotp(teen);
    await auth.confirmTotp(teen, new TOTP({ secret }).generate());
    between = () => auth.changePassword(teen, 'a different long password');
    await expect(
      auth.signInWithPassword({ username: 'una', password: PASSWORD, code: '000000' }),
    ).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect(await tries(teen)).toMatchObject({ failedAttempts: 0, wrongCodes: 0 });
  });
  it('asks for the code of an authenticator app set up meanwhile, and takes no passkey removed meanwhile', async () => {
    const teen = await join('Ivy', 'teen');
    const { secret } = await auth.startTotp(teen);
    between = () => auth.confirmTotp(teen, new TOTP({ secret }).generate());
    await expect(auth.signInWithPassword({ username: 'ivy', password: PASSWORD })).rejects.toMatchObject({
      code: 'CODE_REQUIRED',
    });
    await addPasskey(teen, 'ivy');
    const { challengeId } = await auth.passkeySignInOptions(teen);
    between = () => withAuth(() => db().deleteFrom('passkeys').where('memberId', '=', teen.memberId).execute());
    await expect(auth.reauthWithPasskey(teen, { challengeId, response: { id: 'ivy' } as never })).rejects.toMatchObject(
      { code: 'SIGN_IN_FAILED' },
    );
  });
  it('confirms nobody whose session ended while they were asked', async () => {
    const teen = await join('Wren', 'teen');
    between = () => auth.revokeSession(teen, teen.session!.id);
    await expect(auth.reauthWithPassword(teen, { password: PASSWORD })).rejects.toMatchObject({
      code: 'SIGN_IN_REQUIRED',
    });
  });
  it('turns on no agent for a role that may not have one, and turns one off', async () => {
    const adult = await join('Ozzy', 'adult');
    const save = (who: Ctx, enabled: boolean) =>
      run(who, 'agents.save', { memberId: adult.memberId, name: 'Bot', enabled });
    await save(adult, true);
    await run(owner, 'settings.set_access', { role: 'adult', area: 'agent', level: 'none' });
    await expect(save(adult, true)).rejects.toMatchObject({ status: 403, message: 'Your role can’t have an agent.' });
    await expect(save(owner, true)).rejects.toMatchObject({ status: 403, message: 'Their role can’t have an agent.' });
    await save(adult, false);
    await run(owner, 'settings.set_access', { role: 'adult', area: 'agent', level: 'all' });
    await save(adult, true);
    await run(owner, 'members.set_role', { id: adult.memberId, role: 'kid' });
    await expect(save(owner, true)).rejects.toMatchObject({ message: 'Kids can’t have an agent.' });
    await save(owner, false);
  });
  it('waits its turn with a recovery code too, whatever ends their access', async () => {
    for (let i = 0; i < 8; i++) {
      const name = `rae${i}`,
        teen = await join(name, 'teen'),
        { secret } = await auth.startTotp(teen),
        { recoveryCodes } = await auth.confirmTotp(teen, new TOTP({ secret }).generate());
      let removed: Promise<unknown> = Promise.resolve();
      between = async () => {
        removed = new Promise((r) => setTimeout(r, i)).then(() =>
          run(owner, 'members.set_role', { id: teen.memberId, role: 'kid' }),
        );
      };
      const [signedIn] = await Promise.allSettled([
        auth.signInWithPassword({ username: name, password: PASSWORD, code: recoveryCodes[0] }),
      ]);
      await removed;
      if (signedIn.status === 'rejected') expect(signedIn.reason).toMatchObject({ code: 'SIGN_IN_FAILED' });
      expect(await openSessions(teen)).toEqual([]);
    }
  }, 60_000);
  it('clears the wrong tries with a passkey, and adds none while one is still to come', async () => {
    const adult = await join('Eve', 'adult');
    await addPasskey(adult, 'eve');
    for (let i = 0; i < 2; i++)
      await expect(auth.signInWithPassword({ username: 'eve', password: PASSWORD })).rejects.toMatchObject({
        code: 'PASSKEY_REQUIRED',
      });
    expect(await tries(adult)).toMatchObject({ failedAttempts: 0 });
    await withAuth(() =>
      db()
        .updateTable('credentials')
        .set({ failedAttempts: 3, wrongCodes: 2 })
        .where('memberId', '=', adult.memberId)
        .execute(),
    );
    await auth.signInWithPasskey({
      challengeId: (await auth.passkeySignInOptions()).challengeId,
      response: { id: 'eve' } as never,
    });
    expect(await tries(adult)).toMatchObject({ failedAttempts: 0, wrongCodes: 0 });
  });
  it('takes back only the wait it began itself', async () => {
    const adult = await join('Ada', 'adult');
    await addPasskey(adult, 'ada');
    const until = new Date(Date.now() + 600_000);
    between = () =>
      withAuth(() =>
        db().updateTable('credentials').set({ lockedUntil: until }).where('memberId', '=', adult.memberId).execute(),
      );
    await expect(auth.signInWithPassword({ username: 'ada', password: PASSWORD })).rejects.toMatchObject({
      code: 'PASSKEY_REQUIRED',
    });
    const { lockedUntil } = await withAuth(() =>
      db()
        .selectFrom('credentials')
        .select('lockedUntil')
        .where('memberId', '=', adult.memberId)
        .executeTakeFirstOrThrow(),
    );
    expect(lockedUntil).toEqual(until);
  });
});

describe('a session that has ended', () => {
  it('finishes nothing that makes or changes a way in', async () => {
    const adult = await join('Boris', 'adult'),
      teen = await addMember(owner, 'Cy', 'teen'),
      kid = await addMember(owner, 'Di', 'kid');
    await auth.setKidPin(owner, kid.memberId, '402917');
    const theirs = { ...adult, access: { ...adult.access, settings: 'all' as const } };
    const client = await registerClient({ client_name: 'Test', redirect_uris: ['https://x.test/cb'] });
    const request = {
      client_id: client.client_id,
      redirect_uri: 'https://x.test/cb',
      response_type: 'code',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
    } as never;
    const { challengeId } = await auth.passkeyRegistrationOptions(theirs);
    const works: Record<string, () => Promise<unknown>> = {
      password: () => auth.changePassword(theirs, 'a different long password'),
      connection: () => approveRequest(theirs, request, ['tasks:read'], 'Bot'),
      token: () =>
        run(theirs, 'agents.create_token', { clientName: 'x', agentName: 'Bot', scopes: ['tasks:read'], days: 30 }),
      pin: () => auth.setKidPin(theirs, kid.memberId, '739104'),
      device: () => auth.approveDevice(theirs, 'Laptop'),
      invitation: () => auth.invite(theirs, teen.memberId),
      totp: () => auth.startTotp(theirs),
      'its code': () => auth.confirmTotp(theirs, '000000'),
      'no totp': () => auth.removeTotp(theirs),
      passkey: () => auth.registerPasskey(theirs, { challengeId, response: {} as never, label: 'Key' }),
      'no passkey': () => auth.removePasskey(theirs, kid.memberId),
      'no device': () => auth.revokeDevice(theirs, kid.memberId),
      'an agent turned on': () => run(theirs, 'agents.save', { memberId: adult.memberId, name: 'Atlas' }),
      'a client’s reach': () =>
        run(theirs, 'agents.set_client_access', { id: adult.memberId, scopes: ['tasks:write'] }),
    };
    await auth.revokeSession(adult, adult.session!.id);
    for (const [name, work] of Object.entries(works))
      await expect(work(), name).rejects.toMatchObject({ code: 'SIGN_IN_REQUIRED' });
    // Signed in still, but no adult any more.
    const again = (await ctxOf(await auth.signInWithPassword({ username: 'boris', password: PASSWORD })))!;
    await run(owner, 'members.set_role', { id: adult.memberId, role: 'teen' });
    for (const work of [
      () => auth.approveDevice(again, 'Laptop'),
      () => auth.setKidPin(again, kid.memberId, '739104'),
      () => auth.invite({ ...again, access: theirs.access }, teen.memberId),
    ])
      await expect(work()).rejects.toMatchObject({ status: 403 });
  });
});

describe('an invitation used at the same moment', () => {
  it('leaves nobody signed in whose access was ended, and neither side fails for the other', async () => {
    for (const how of ['set_role', 'remove'] as const)
      for (let i = 0; i < 12; i++) {
        const name = `pat${how.slice(0, 1)}${i}`,
          who = await addMember(owner, name, 'teen');
        // Half join for the first time, and half have a sign-in to replace.
        if (i % 2)
          await auth.acceptInvite({ token: await inviteToken(owner, who), username: name, password: PASSWORD });
        const token = await inviteToken(owner, who, !!(i % 2));
        const [accepted, ended] = await Promise.allSettled([
          auth.acceptInvite({ token, username: name, password: PASSWORD }),
          // Hashing the password comes first, and takes a while.
          new Promise((r) => setTimeout(r, i * 8)).then(() =>
            run(owner, `members.${how}`, { id: who.memberId, ...(how === 'set_role' ? { role: 'kid' } : {}) }),
          ),
        ]);
        expect(ended.status).toBe('fulfilled');
        if (accepted.status === 'rejected') expect(accepted.reason).toMatchObject({ code: 'INVITE_INVALID' });
        expect(await openSessions(who)).toEqual([]);
      }
  }, 60_000);
  it('ends every other session, and a password change of one of those does nothing', async () => {
    for (let i = 0; i < 10; i++) {
      const name = `quin${i}`,
        who = await join(name, 'teen'),
        token = await inviteToken(owner, who, true);
      const [accepted, changed] = await Promise.allSettled([
        auth.acceptInvite({ token, username: name, password: 'the recovered long password' }),
        auth.changePassword(who, 'a different long password'),
      ]);
      // Whichever came first, one of them holds and the other is told so.
      expect([accepted.status, changed.status].sort()).toEqual(['fulfilled', 'rejected']);
      const good = accepted.status === 'fulfilled' ? 'the recovered long password' : 'a different long password';
      expect(await ctxOf(await auth.signInWithPassword({ username: name, password: good }))).toBeTruthy();
    }
  }, 60_000);
});
