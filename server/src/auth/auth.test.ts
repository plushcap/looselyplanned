import { Secret, TOTP } from 'otpauth';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../core/context.ts';
import { registry } from '../actions/registry.ts';
import { runAction } from '../core/action.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { PASSWORD, addMember, agentFor, as, freshHousehold, inviteToken, joined, signedIn } from '../test/helpers.ts';
import {
  acceptInvite,
  reauthWithPassword,
  approveDevice,
  changePassword,
  confirmTotp,
  ctxForSession,
  sessionCookie,
  invite,
  kidsOnDevice,
  needsSetup,
  removeTotp,
  revokeDevice,
  revokeSession,
  securityOverview,
  setKidPin,
  setup,
  setupCode,
  signInWithPassword,
  signInWithPin,
  signOut,
  startTotp,
  sweepAuth,
} from './service.ts';

let owner: Ctx, token: string, used: string, recovery: string[];
beforeAll(async () => {
  ({ owner, token } = await freshHousehold());
});
const signIn = (code?: string, password = PASSWORD) => signInWithPassword({ username: 'Olive', password, code });

describe('sign-in', () => {
  it('sets up once, and only with the code from the server', async () => {
    expect(await needsSetup()).toBe(false);
    const again = { household: 'X', timeZone: 'UTC', name: 'X', username: 'xxx', password: PASSWORD };
    await expect(setup({ ...again, code: 'wrong' })).rejects.toMatchObject({ status: 403 });
    await expect(setup({ ...again, code: setupCode() })).rejects.toMatchObject({ status: 409 });
  });
  it('holds an Owner with only a password to setting up a second factor', async () => {
    expect((await ctxForSession(token))!.mfaSetupRequired).toBe(true);
    const { secret } = await startTotp(owner);
    used = new TOTP({ secret: Secret.fromBase32(secret) }).generate();
    ({ recoveryCodes: recovery } = await confirmTotp(owner, used));
    expect((await ctxForSession(token))!.mfaSetupRequired).toBe(false);
    await expect(removeTotp(owner)).rejects.toMatchObject({ status: 409 });
  });
  it('asks for the code only once the password is right, and takes each code once', async () => {
    await expect(signIn(undefined, 'wrong password here')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    await expect(signIn()).rejects.toMatchObject({ code: 'CODE_REQUIRED' });
    // The same code, not a new one: when the half minute turns in between, a new one is rightly taken.
    await expect(signIn(used)).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect(await ctxForSession(sessionCookie((await signIn(recovery[0])).token))).not.toBeNull();
    await expect(signIn(recovery[0])).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
  });
  it('ends other sign-ins when the password changes', async () => {
    const other = await signIn(recovery[1]);
    await changePassword(owner, 'a different long password');
    expect(await ctxForSession(sessionCookie(other.token))).toBeNull();
    expect(await ctxForSession(token)).not.toBeNull();
  });
  it('locks an account after repeated guesses, even sent together', async () => {
    const tries = await Promise.allSettled(Array.from({ length: 12 }, () => signIn(undefined, 'guess guess guess')));
    expect(tries.every((t) => t.status === 'rejected')).toBe(true);
    await expect(signIn(recovery[2], 'a different long password')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
  });
  it('lets an invited person join once', async () => {
    const adult = await addMember(owner, 'Ash', 'adult');
    await expect(invite(await signedIn(adult), adult.memberId)).rejects.toMatchObject({ status: 403 });
    const first = await inviteToken(owner, adult);
    await expect(acceptInvite({ token: first, username: 'olive', password: PASSWORD })).rejects.toMatchObject({
      code: 'USERNAME_TAKEN',
    });
    expect((await acceptInvite({ token: first, username: 'ash', password: PASSWORD })).mfaSetupRequired).toBe(true);
    await expect(acceptInvite({ token: first, username: 'ash2', password: PASSWORD })).rejects.toMatchObject({
      code: 'INVITE_INVALID',
    });
    await expect(invite(owner, adult.memberId)).rejects.toMatchObject({ code: 'REPLACES_SIGN_IN' });
    const again = (await invite(owner, adult.memberId, true)).url.split('#')[1]!;
    const told = await withScope({ kind: 'member', householdId: adult.householdId, memberId: adult.memberId }, () =>
      db().selectFrom('notifications').select('title').where('memberId', '=', adult.memberId).execute(),
    );
    expect(told.map((n) => n.title)).toContain(`${owner.memberName} made a new invitation for you`);
    await acceptInvite({ token: again, username: 'ash', password: PASSWORD });
    const log = await withScope({ kind: 'system', householdId: adult.householdId }, () =>
      db()
        .selectFrom('auditLog')
        .select(['event', 'detail'])
        .where('event', 'in', ['member.invited', 'member.sign_in_replaced'])
        .orderBy('createdAt')
        .execute(),
    );
    expect(log.map((l) => l.event)).toEqual(['member.invited', 'member.invited', 'member.sign_in_replaced']);
  });
  it('takes a kid PIN only on an approved device', async () => {
    const kid = await addMember(owner, 'Kit', 'kid');
    await expect(setKidPin(owner, kid.memberId, '123456')).rejects.toMatchObject({ code: 'WEAK_PIN' });
    await setKidPin(owner, kid.memberId, '402917');
    expect(await kidsOnDevice('lpd_made-up')).toEqual([]);
    await expect(signInWithPin('lpd_made-up', kid.memberId, '402917')).rejects.toMatchObject({ status: 403 });
    const device = await approveDevice(owner, 'Kitchen tablet');
    expect(await kidsOnDevice(device)).toHaveLength(1);
    await expect(signInWithPin(device, kid.memberId, '402918')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect(
      (await ctxForSession(sessionCookie((await signInWithPin(device, kid.memberId, '402917')).token)))!.ctx.role,
    ).toBe('kid');
  });
});

describe('what ends with a sign-in, and what a wrong try costs', () => {
  const run = (who: Ctx, name: string, input: unknown) => runAction(registry, who, name, input);
  const credentials = (who: Ctx) =>
    withAuth(() =>
      db().selectFrom('credentials').selectAll().where('memberId', '=', who.memberId).executeTakeFirstOrThrow(),
    );
  const setCredentials = (
    who: Ctx,
    to: { failedAttempts?: number; wrongCodes?: number; countedAt?: Date; lockedUntil?: Date | null },
  ) => withAuth(() => db().updateTable('credentials').set(to).where('memberId', '=', who.memberId).execute());
  const subscribe = (who: Ctx, name: string) =>
    run(who, 'notifications.subscribe', {
      subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: 'x', auth: 'y' } },
    });
  const subscribed = async (who: Ctx) =>
    (
      await withScope({ kind: 'system', householdId: owner.householdId }, () =>
        db().selectFrom('pushSubscriptions').select('sessionId').where('memberId', '=', who.memberId).execute(),
      )
    ).map((p) => p.sessionId);
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  it('forgets a wrong try every two minutes, so one address can’t keep someone out', async () => {
    const { who } = await joined(owner, 'Tess', 'teen');
    const wrong = () =>
      expect(signInWithPassword({ username: 'tess', password: 'guess guess guess' })).rejects.toMatchObject({
        code: 'SIGN_IN_FAILED',
      });
    // Five tries each quarter of an hour, all that one address gets. If none were forgotten, the second five would lock it.
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 5; i++) await wrong();
      expect((await credentials(who)).lockedUntil).toBeNull();
      const { countedAt } = await credentials(who);
      await setCredentials(who, { countedAt: new Date(countedAt!.getTime() - 15 * 60_000) });
    }
    // Just under two minutes apart, what is left of each counts toward the next.
    await setCredentials(who, { failedAttempts: 5, countedAt: ago(3) });
    await wrong();
    const { failedAttempts, countedAt } = await credentials(who);
    expect(failedAttempts).toBe(5);
    expect(Math.round((Date.now() - countedAt!.getTime()) / 60_000)).toBe(1);
    // Many at once still lock it, and the right password waits too.
    await setCredentials(who, { failedAttempts: 9, countedAt: new Date() });
    await wrong();
    expect((await credentials(who)).lockedUntil).not.toBeNull();
    await expect(signInWithPassword({ username: 'tess', password: PASSWORD })).rejects.toMatchObject({
      code: 'SIGN_IN_FAILED',
    });
  }, 60_000);
  it('doesn’t lock someone out for a right password with the code still to come', async () => {
    await setCredentials(owner, { failedAttempts: 15, countedAt: new Date(), lockedUntil: null });
    await expect(signIn(undefined, 'a different long password')).rejects.toMatchObject({ code: 'CODE_REQUIRED' });
    expect(await credentials(owner)).toMatchObject({ failedAttempts: 15, lockedUntil: null });
    // A wrong code keeps the wait it began.
    await expect(signIn('000000', 'a different long password')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect((await credentials(owner)).lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    await setCredentials(owner, { failedAttempts: 0, wrongCodes: 0, lockedUntil: null });
  });
  it('keeps wrong PINs, however long ago', async () => {
    const kid = await addMember(owner, 'Kai', 'kid');
    await setKidPin(owner, kid.memberId, '402917');
    const tablet = await approveDevice(owner, 'Hall tablet');
    await setCredentials(kid, { failedAttempts: 9, countedAt: ago(600) });
    await expect(signInWithPin(tablet, kid.memberId, '111111')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect(await credentials(kid)).toMatchObject({ failedAttempts: 10, lockedUntil: expect.any(Date) });
    // Nor by the way that confirms a password, which a signed-in kid can reach too.
    await setCredentials(kid, { failedAttempts: 9, countedAt: ago(600), lockedUntil: null });
    await expect(reauthWithPassword(kid, { password: 'x' })).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect(await credentials(kid)).toMatchObject({ failedAttempts: 10 });
  });
  it('ends the wait with a new password', async () => {
    const { who } = await joined(owner, 'Pia', 'teen');
    await setCredentials(who, { failedAttempts: 16, wrongCodes: 16, countedAt: new Date(), lockedUntil: ago(-15) });
    await changePassword(
      { ...who, session: { ...who.session!, reauthenticatedAt: new Date() } },
      'a different long password',
    );
    expect(await credentials(who)).toMatchObject({ failedAttempts: 0, wrongCodes: 0, lockedUntil: null });
    await expect(signInWithPassword({ username: 'pia', password: PASSWORD })).rejects.toMatchObject({ status: 401 });
    expect((await credentials(who)).lockedUntil).toBeNull();
  });
  it('doesn’t forget wrong codes after a right password until its person signs in', async () => {
    const password = 'a different long password';
    for (let i = 0; i < 3; i++) await expect(signIn('000000', password)).rejects.toMatchObject({ status: 401 });
    await setCredentials(owner, { countedAt: ago(60) });
    await expect(signIn(undefined, 'guess guess guess')).rejects.toMatchObject({ status: 401 });
    expect(await credentials(owner)).toMatchObject({ failedAttempts: 4, wrongCodes: 3 });
    await setCredentials(owner, { failedAttempts: 0, wrongCodes: 0, lockedUntil: null });
  });
  it('opens nothing for what was ended while it was checked', async () => {
    const kid = await addMember(owner, 'Finn', 'kid');
    await setKidPin(owner, kid.memberId, '402917');
    const tablet = await approveDevice(owner, 'Attic tablet');
    const { who } = await joined(owner, 'Gwen', 'teen');
    /** Ends it in a transaction still open when the other starts, and closed before that one can finish. */
    const meanwhile = async (end: () => Promise<unknown>, then: () => Promise<unknown>, status = 403) => {
      let ended = () => {};
      const first = new Promise<void>((r) => (ended = r));
      const ending = withAuth(async () => {
        await end();
        ended();
        await new Promise((r) => setTimeout(r, 1500));
      });
      await first;
      await expect(then()).rejects.toMatchObject({ status });
      await ending;
    };
    await meanwhile(
      () =>
        db()
          .updateTable('approvedDevices')
          .set({ revokedAt: new Date() })
          .where('label', '=', 'Attic tablet')
          .execute(),
      () => signInWithPin(tablet, kid.memberId, '402917'),
    );
    await meanwhile(
      () => db().updateTable('sessions').set({ revokedAt: new Date() }).where('id', '=', who.session!.id).execute(),
      () => subscribe(who, 'late'),
      401,
    );
    expect(await subscribed(who)).toEqual([]);
  });
  it('counts a PIN only against a kid', async () => {
    const device = await approveDevice(owner, 'Hall tablet');
    await expect(signInWithPin(device, owner.memberId, '402917')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect((await credentials(owner)).failedAttempts).toBe(0);
  });
  it('ends an unused invitation when the password changes, and keeps only the last one made', async () => {
    const { who, cookie } = await joined(owner, 'Uma', 'teen');
    const before = await inviteToken(owner, who, true);
    await changePassword(who, 'a different long password');
    expect(await ctxForSession(cookie)).not.toBeNull();
    const take = (token: string) => acceptInvite({ token, username: 'uma', password: PASSWORD });
    await expect(take(before)).rejects.toMatchObject({ code: 'INVITE_INVALID' });
    const both = await Promise.all([inviteToken(owner, who, true), inviteToken(owner, who, true)]);
    const taken = await Promise.allSettled(both.map(take));
    expect(taken.filter((t) => t.status === 'fulfilled')).toHaveLength(1);
  });
  it('still knows that an invitation replaces a sign-in after the person was a Kid for a while', async () => {
    const { who, cookie } = await joined(owner, 'Vera', 'adult');
    await run(owner, 'members.set_role', { id: who.memberId, role: 'kid' });
    expect(await ctxForSession(cookie)).toBeNull();
    expect(await credentials(who)).toMatchObject({ username: null, passwordHash: null, hadPassword: true });
    await run(owner, 'members.set_role', { id: who.memberId, role: 'adult' });
    await expect(invite(owner, who.memberId)).rejects.toMatchObject({ code: 'REPLACES_SIGN_IN' });
    const told = await as(who, () => db().selectFrom('notifications').select('title').execute());
    expect(told.filter((n) => n.title === `${owner.memberName} changed your role`)).toHaveLength(2);
  });
  it('ends a kid’s session with the device it was opened on, and a device with the adult who approved it', async () => {
    const kid = await addMember(owner, 'Wes', 'kid');
    await setKidPin(owner, kid.memberId, '402917');
    const enter = async (device: string) => sessionCookie((await signInWithPin(device, kid.memberId, '402917')).token);
    const ofOwner = await approveDevice(owner, 'Den tablet'),
      onOwners = await enter(ofOwner);
    for (const end of ['set_role', 'remove'] as const) {
      const { who } = await joined(owner, end === 'remove' ? 'Xena' : 'Yuri', 'adult');
      const theirs = await approveDevice(who, 'Their laptop'),
        onTheirs = await enter(theirs);
      await run(owner, `members.${end}`, { id: who.memberId, ...(end === 'set_role' ? { role: 'teen' } : {}) });
      expect(await ctxForSession(onTheirs)).toBeNull();
      expect(await kidsOnDevice(theirs)).toEqual([]);
      // Even if ending it had been forgotten: whoever approved it has to be an adult here still.
      await withAuth(() =>
        db().updateTable('approvedDevices').set({ revokedAt: null }).where('approvedBy', '=', who.memberId).execute(),
      );
      expect(await kidsOnDevice(theirs)).toEqual([]);
      await expect(enter(theirs)).rejects.toMatchObject({ status: 403 });
    }
    expect(await ctxForSession(onOwners)).not.toBeNull();
    const { devices } = await securityOverview(owner);
    await revokeDevice(owner, devices.find((d) => d.label === 'Den tablet')!.id);
    expect(await ctxForSession(onOwners)).toBeNull();
  });
  it('stops a device’s notifications with its session', async () => {
    const { who: phone } = await joined(owner, 'Zoe', 'teen');
    const on = async (name: string) => {
      const s = await signInWithPassword({ username: 'zoe', password: PASSWORD });
      const cookie = sessionCookie(s.token),
        { ctx } = (await ctxForSession(cookie))!;
      await subscribe(ctx, name);
      return { ...ctx, cookie };
    };
    await subscribe(phone, 'phone');
    const [laptop, tablet, desk] = [await on('laptop'), await on('tablet'), await on('desk')];
    expect(await subscribed(phone)).toHaveLength(4);
    await revokeSession(phone, laptop.session!.id);
    await signOut(tablet.cookie);
    // Again, and with nothing a session could be in: neither is a problem.
    for (const cookie of [tablet.cookie, 'made up', undefined]) await signOut(cookie);
    expect((await subscribed(phone)).sort()).toEqual([phone.session!.id, desk.session!.id].sort());
    // Another sign-in on the same device turns them on again for itself.
    const endpoint = 'https://fcm.googleapis.com/fcm/send/desk';
    expect(await run(desk, 'notifications.subscribed', { endpoint })).toEqual({ on: true });
    expect(await run(phone, 'notifications.subscribed', { endpoint })).toEqual({ on: false });
    await changePassword(phone, 'a different long password');
    expect(await subscribed(phone)).toEqual([phone.session!.id]);
    // One left idle still gets them. One that has run out doesn't.
    await withAuth(() =>
      db()
        .updateTable('sessions')
        .set({ lastUsedAt: ago(20_000) })
        .execute(),
    );
    await sweepAuth();
    expect(await subscribed(phone)).toHaveLength(1);
    await withAuth(() =>
      db()
        .updateTable('sessions')
        .set({ expiresAt: ago(1) })
        .where('id', '=', phone.session!.id)
        .execute(),
    );
    await sweepAuth();
    expect(await subscribed(phone)).toEqual([]);
  });
  it('lets only a person, or whoever invites, change the address invitations go to', async () => {
    const { who: adult } = await joined(owner, 'Abe', 'adult'),
      { who: other } = await joined(owner, 'Bea', 'adult'),
      kid = await addMember(owner, 'Cal', 'kid');
    const email = (who: Ctx, of: Ctx, to: string | null) =>
      run(who, 'family.update_profile', { id: of.memberId, email: to, phone: '555 0100' });
    await expect(email(adult, other, 'abe@example.com')).rejects.toMatchObject({ status: 403 });
    await email(other, other, 'bea@example.com');
    // The rest of the form comes with the address as it was.
    await email(adult, other, 'bea@example.com');
    await email(adult, kid, 'cal@example.com');
    await email(owner, other, 'bea@example.org');
    for (const agent of [await agentFor(owner), await agentFor(other)])
      await expect(email(agent, other, 'x@example.com')).rejects.toMatchObject({ status: 403 });
    // The database holds to it as well, whatever an action forgets.
    const write = (who: Ctx, of: Ctx) =>
      as(who, () =>
        db()
          .updateTable('memberProfiles')
          .set({ email: 'y@example.com' })
          .where('memberId', '=', of.memberId)
          .execute(),
      );
    // Nor does leaving it out change it.
    for (const who of [adult, await agentFor(other)])
      await run(who, 'family.update_profile', { id: other.memberId, phone: '555 0199' });
    await expect(write(adult, other)).rejects.toMatchObject({ code: '42501' });
    await expect(write(await agentFor(other), other)).rejects.toMatchObject({ code: '42501' });
    await write(adult, kid);
    // Nor by moving a row of their own onto someone, nor by deleting one.
    const move = (who: Ctx, to: Ctx) =>
      as(who, () =>
        db()
          .updateTable('memberProfiles')
          .set({ memberId: to.memberId })
          .where('memberId', '=', who.memberId)
          .execute(),
      );
    await run(adult, 'family.update_profile', { id: adult.memberId, email: 'abe@example.com' });
    await expect(move(adult, await addMember(owner, 'Dee', 'teen'))).rejects.toMatchObject({ code: '42501' });
    await expect(
      as(adult, () => db().deleteFrom('memberProfiles').where('memberId', '=', other.memberId).execute()),
    ).rejects.toMatchObject({ code: '42501' });
    // An adult for a Kid, not whoever may change the family.
    const { who: teen } = await joined(owner, 'Eli', 'teen');
    await run(owner, 'settings.set_access', { role: 'teen', area: 'family', level: 'all' });
    const bare = await addMember(owner, 'Fay', 'kid');
    await email(adult, bare, 'fay@example.com');
    const wide = { ...teen, access: { ...teen.access, family: 'all' as const } };
    await expect(email(wide, kid, 'eli@example.com')).rejects.toMatchObject({ status: 403 });
    await expect(write(wide, bare)).rejects.toMatchObject({ code: '42501' });
    await run(owner, 'settings.set_access', { role: 'teen', area: 'family', level: 'own' });
    const told = await as(other, () => db().selectFrom('notifications').select('title').execute());
    expect(told.map((n) => n.title)).toEqual([`${owner.memberName} changed your email address`]);
  });
});
