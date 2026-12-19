import { Secret, TOTP } from 'otpauth';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../core/context.ts';
import { PASSWORD, addMember, freshHousehold } from '../test/helpers.ts';
import { acceptInvite, approveDevice, changePassword, confirmTotp, ctxForSession, invite, kidsOnDevice, needsSetup, removeTotp, setKidPin, setup, setupCode, signInWithPassword, signInWithPin, startTotp } from './service.ts';

let owner: Ctx, token: string, totp: TOTP, recovery: string[];
beforeAll(async () => { ({ owner, token } = await freshHousehold()); });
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
    totp = new TOTP({ secret: Secret.fromBase32(secret) });
    ({ recoveryCodes: recovery } = await confirmTotp(owner, totp.generate()));
    expect((await ctxForSession(token))!.mfaSetupRequired).toBe(false);
    await expect(removeTotp(owner)).rejects.toMatchObject({ status: 409 });
  });
  it('asks for the code only once the password is right, and takes each code once', async () => {
    await expect(signIn(undefined, 'wrong password here')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    await expect(signIn()).rejects.toMatchObject({ code: 'CODE_REQUIRED' });
    await expect(signIn(totp.generate())).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
    expect((await signIn(recovery[0])).token).toMatch(/^lps_/);
    await expect(signIn(recovery[0])).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
  });
  it('ends other sign-ins when the password changes', async () => {
    const other = await signIn(recovery[1]);
    await changePassword(owner, 'a different long password');
    expect(await ctxForSession(other.token)).toBeNull();
    expect(await ctxForSession(token)).not.toBeNull();
  });
  it('locks an account after repeated guesses, even sent together', async () => {
    const tries = await Promise.allSettled(Array.from({ length: 12 }, () => signIn(undefined, 'guess guess guess')));
    expect(tries.every((t) => t.status === 'rejected')).toBe(true);
    await expect(signIn(recovery[2], 'a different long password')).rejects.toMatchObject({ code: 'SIGN_IN_FAILED' });
  });
  it('lets an invited person join once', async () => {
    const adult = await addMember(owner, 'Ash', 'adult');
    await expect(invite(adult, adult.memberId)).rejects.toMatchObject({ status: 403 });
    const inviteToken = (await invite(owner, adult.memberId)).url.split('#')[1]!;
    await expect(acceptInvite({ token: inviteToken, username: 'olive', password: PASSWORD })).rejects.toMatchObject({ code: 'USERNAME_TAKEN' });
    expect((await acceptInvite({ token: inviteToken, username: 'ash', password: PASSWORD })).mfaSetupRequired).toBe(true);
    await expect(acceptInvite({ token: inviteToken, username: 'ash2', password: PASSWORD })).rejects.toMatchObject({ code: 'INVITE_INVALID' });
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
    expect((await ctxForSession((await signInWithPin(device, kid.memberId, '402917')).token))!.ctx.role).toBe('kid');
  });
});
