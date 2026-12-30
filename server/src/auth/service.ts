import { createHmac, randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  AREA_NAMES,
  DEFAULT_ACCESS,
  DEFAULT_CATEGORIES,
  DEFAULT_CONTACT_TAGS,
  DEFAULT_PURCHASE_CATEGORIES,
  DEFAULT_RELATIONSHIP_TYPES,
  DEFAULT_SETTINGS,
  ROLES,
  type AccessLevel,
  type Area,
  type HouseholdSettings,
  type Role,
} from '@lp/shared';
import { generateNKeysBetween } from 'fractional-indexing';
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import { config, secret } from '../core/config.ts';
import type { Ctx } from '../core/context.ts';
import { hashPassword, hashToken, newToken, openSealed, sameText, seal, verifyPassword } from '../core/crypto.ts';
import { AppError, conflict, forbidden, invalid, unauthorized } from '../core/errors.ts';
import { db, withAuth, withScope, knowsZone } from '../db/db.ts';
import { audit } from '../services/audit.ts';
import { ensureFolder } from '../services/folders.ts';
import { sendEmail } from '../services/email.ts';
import { inviteEmail, whenIn } from '../services/email-templates.ts';
import { notify } from '../services/notify.ts';

const origin = (): string => new URL(config().APP_URL).origin;
const rpId = (): string => new URL(config().APP_URL).hostname;
/** Post-quantum ML-DSA first; today's authenticators fall back to Ed25519, P-256 and RSA. */
const PASSKEY_ALGORITHMS = [-50, -49, -8, -7, -257];
const WRONG = (): AppError => unauthorized("That didn't match. Check your details and try again.", 'SIGN_IN_FAILED');
export type Method = 'password' | 'passkey' | 'pin' | 'invite';
/** A new session. Its token goes to the browser only through `sessionCookie`, sealed. */
export interface NewSession {
  token: string;
  csrf: string;
  mfaSetupRequired: boolean;
}

// ── First run ────────────────────────────────────────────────────────────────────────
/** Proves whoever creates the Owner can read the server's secrets: scripts/setup-code prints it. */
export const setupCode = (): string =>
  createHmac('sha256', secret('token_hash_key')).update('first-run-setup').digest('base64url').slice(0, 20);
export const needsSetup = (): Promise<boolean> =>
  withAuth(async () => !(await db().selectFrom('households').select('id').executeTakeFirst()));

export async function setup(
  input: { code: string; household: string; timeZone: string; name: string; username: string; password: string },
  userAgent?: string,
): Promise<NewSession> {
  if (!sameText(input.code.trim(), setupCode()))
    throw forbidden('That setup code is not right. Run the setup-code command on the server to see it.');
  checkPassword(input.password, input.username);
  const passwordHash = await hashPassword(input.password);
  const { householdId, memberId } = await withAuth(async () => {
    await sql`select pg_advisory_xact_lock(hashtext('lp-setup'))`.execute(db());
    if (await db().selectFrom('households').select('id').executeTakeFirst())
      throw conflict('This household is already set up. Sign in instead.');
    if (!(await knowsZone(input.timeZone))) throw invalid('Choose a time zone.');
    const household = await db()
      .insertInto('households')
      .values({ name: input.household, timeZone: input.timeZone, settings: JSON.stringify(DEFAULT_SETTINGS) })
      .returning('id')
      .executeTakeFirstOrThrow();
    const member = await db()
      .insertInto('members')
      .values({ householdId: household.id, name: input.name, role: 'owner' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('credentials')
      .values({ memberId: member.id, username: input.username, passwordHash })
      .execute();
    await db()
      .insertInto('roleAccess')
      .values(
        ROLES.flatMap((role) =>
          AREA_NAMES.map((area) => ({ householdId: household.id, role, area, level: DEFAULT_ACCESS[role][area] })),
        ),
      )
      .execute();
    await audit('household.created', { householdId: household.id, memberId: member.id });
    return { householdId: household.id, memberId: member.id };
  });
  await withScope({ kind: 'system', householdId }, async () => {
    const ranks = generateNKeysBetween(null, null, DEFAULT_CATEGORIES.length),
      purchaseRanks = generateNKeysBetween(null, null, DEFAULT_PURCHASE_CATEGORIES.length);
    await db()
      .insertInto('taskCategories')
      .values(DEFAULT_CATEGORIES.map((name, i) => ({ name, rank: ranks[i]! })))
      .execute();
    await db()
      .insertInto('purchaseCategories')
      .values(
        DEFAULT_PURCHASE_CATEGORIES.map(([name, icon, kind], i) => ({ name, icon, kind, rank: purchaseRanks[i]! })),
      )
      .execute();
    await db()
      .insertInto('contactTags')
      .values(DEFAULT_CONTACT_TAGS.map(([key, label], i) => ({ key, label, sortOrder: (i + 1) * 10 })))
      .execute();
    await db()
      .insertInto('contactRelationshipTypes')
      .values(
        DEFAULT_RELATIONSHIP_TYPES.map(([key, label, inverseKey, category], i) => ({
          key,
          label,
          inverseKey,
          category,
          isSymmetric: key === inverseKey,
          sortOrder: (i + 1) * 10,
        })),
      )
      .execute();
    const roots = {
      projects: 'Projects',
      purchases: 'Purchases',
      trips: 'Trips',
      contacts: 'Contacts',
      family: 'Family',
      health: 'Health',
      autos: 'Autos',
    } as const;
    await db()
      .insertInto('folders')
      .values(Object.entries(roots).map(([root, name]) => ({ root, name })))
      .execute();
    await ensureFolder({ type: 'health', id: memberId });
  });
  return withAuth(() => startSession(memberId, 'password', userAgent, true));
}

// ── Sessions ─────────────────────────────────────────────────────────────────────────
/** Owner and Adults need a passkey, or a password with an authenticator code. */
async function lacksSecondFactor(memberId: string): Promise<boolean> {
  const row = await db()
    .selectFrom('members as m')
    .leftJoin('credentials as c', 'c.memberId', 'm.id')
    .select([
      'm.role',
      'c.totpConfirmedAt',
      (eb) =>
        eb.exists(eb.selectFrom('passkeys as p').select('p.id').whereRef('p.memberId', '=', 'm.id')).as('hasPasskey'),
    ])
    .where('m.id', '=', memberId)
    .executeTakeFirstOrThrow();
  return (row.role === 'owner' || row.role === 'adult') && !row.totpConfirmedAt && !row.hasPasskey;
}
async function startSession(
  memberId: string,
  method: Method,
  userAgent: string | undefined,
  reauthenticated: boolean,
): Promise<NewSession> {
  const token = newToken('lps');
  const { id } = await db()
    .insertInto('sessions')
    .values({
      memberId,
      tokenHash: hashToken(token),
      method,
      userAgent: userAgent?.slice(0, 300) ?? null,
      reauthenticatedAt: reauthenticated ? new Date() : null,
      expiresAt: new Date(Date.now() + config().SESSION_DAYS * 86_400_000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const member = await db()
    .selectFrom('members')
    .select('householdId')
    .where('id', '=', memberId)
    .executeTakeFirstOrThrow();
  await audit('sign_in', { householdId: member.householdId, memberId }, { method, sessionId: id });
  return { token, csrf: csrfToken(id), mfaSetupRequired: await lacksSecondFactor(memberId) };
}
/** Proof a request came from our own page: tied to the session's id, so nothing of the token the cookie carries goes into it. */
export const csrfToken = (sessionId: string): string =>
  createHmac('sha256', secret('token_hash_key')).update(`csrf:${sessionId}`).digest('base64url');
/** The browser keeps the session token sealed, so a cookie read off a device is useless to any server but this one. */
export const sessionCookie = (token: string): string => seal(token, 'cookie:lp_session');
function tokenFromCookie(value: string): string | null {
  try {
    return openSealed(value, 'cookie:lp_session').toString();
  } catch {
    return null;
  }
}

/** Member, role, matrix and settings, read fresh on every request so a change applies at once. */
export async function loadCtx(memberId: string): Promise<Ctx | null> {
  const row = await db()
    .selectFrom('members as m')
    .innerJoin('households as h', 'h.id', 'm.householdId')
    .select(['m.id', 'm.name', 'm.role', 'm.householdId', 'h.settings'])
    .where('m.id', '=', memberId)
    .where('m.deletedAt', 'is', null)
    .executeTakeFirst();
  if (!row) return null;
  const levels = await db().selectFrom('roleAccess').select(['area', 'level']).where('role', '=', row.role).execute();
  const access = Object.fromEntries(AREA_NAMES.map((a) => [a, 'none'])) as Record<Area, AccessLevel>;
  for (const l of levels) if (l.area in access) access[l.area as Area] = l.level;
  return {
    householdId: row.householdId,
    memberId: row.id,
    memberName: row.name,
    role: row.role as Role,
    access,
    settings: { ...DEFAULT_SETTINGS, ...(row.settings as Partial<HouseholdSettings>) },
  };
}
/** The session a cookie names. One the server can't open is no session. */
export function ctxForSession(cookie: string): Promise<{ ctx: Ctx; mfaSetupRequired: boolean; method: string } | null> {
  const token = tokenFromCookie(cookie);
  if (!token) return Promise.resolve(null);
  return withAuth(async () => {
    const s = await db()
      .selectFrom('sessions')
      .select(['id', 'memberId', 'reauthenticatedAt', 'lastUsedAt', 'method'])
      .where('tokenHash', '=', hashToken(token))
      .where('revokedAt', 'is', null)
      .where('expiresAt', '>', new Date())
      .where('lastUsedAt', '>', new Date(Date.now() - config().SESSION_IDLE_HOURS * 3_600_000))
      .executeTakeFirst();
    if (!s) return null;
    if (Date.now() - s.lastUsedAt.getTime() > 60_000)
      await db().updateTable('sessions').set({ lastUsedAt: new Date() }).where('id', '=', s.id).execute();
    const ctx = await loadCtx(s.memberId);
    return (
      ctx && {
        ctx: { ...ctx, session: { id: s.id, reauthenticatedAt: s.reauthenticatedAt } },
        method: s.method,
        mfaSetupRequired: await lacksSecondFactor(s.memberId),
      }
    );
  });
}
export const REAUTH_MS = 5 * 60_000;
export const recentlyReauthenticated = (ctx: Ctx): boolean =>
  !ctx.agent && !!ctx.session?.reauthenticatedAt && Date.now() - ctx.session.reauthenticatedAt.getTime() < REAUTH_MS;
export const signOut = (ctx: Ctx): Promise<void> =>
  withAuth(async () => {
    await db().updateTable('sessions').set({ revokedAt: new Date() }).where('id', '=', ctx.session!.id).execute();
  });

// ── Password and authenticator code ──────────────────────────────────────────────────
export function checkPassword(password: string, username: string): void {
  if (password.length < 12) throw invalid('Use a password of at least 12 characters.', 'WEAK_PASSWORD');
  if (password.length > 256) throw invalid('Use a password of at most 256 characters.', 'WEAK_PASSWORD');
  if (password.toLowerCase().includes(username.toLowerCase()) || new Set(password).size < 6)
    throw invalid('That password is too easy to guess. Try a few unrelated words.', 'WEAK_PASSWORD');
}
/**
 * Count the attempt before checking it, in its own transaction, so parallel guesses can't share
 * one count. From the tenth failure an account waits, up to 15 minutes. Five wrong tries for one name from one address are
 * stopped before this (`nameGuess`), so someone else guessing locks the account only from several addresses.
 */
const LOCK_AFTER = 10;
async function takeAttempt(where: { username: string } | { memberId: string }) {
  return withAuth(async () => {
    const column = 'username' in where ? 'username' : 'memberId',
      value = 'username' in where ? where.username : where.memberId;
    const row = await db()
      .selectFrom('credentials as c')
      .innerJoin('members as m', 'm.id', 'c.memberId')
      .select([
        'c.memberId',
        'c.passwordHash',
        'c.pinHash',
        'c.totpSecretSealed',
        'c.totpConfirmedAt',
        'c.failedAttempts',
        'c.lockedUntil',
        'm.role',
        'm.householdId',
      ])
      .where(`c.${column}`, '=', value)
      .where('m.deletedAt', 'is', null)
      .forUpdate('c')
      .executeTakeFirst();
    if (!row) return null;
    if (row.lockedUntil && row.lockedUntil > new Date()) return { ...row, locked: true };
    const failed = row.failedAttempts + 1;
    await db()
      .updateTable('credentials')
      .set({
        failedAttempts: failed,
        lockedUntil:
          failed >= LOCK_AFTER
            ? new Date(Date.now() + Math.min(15 * 60_000, 15_000 * 2 ** (failed - LOCK_AFTER)))
            : null,
      })
      .where('memberId', '=', row.memberId)
      .execute();
    return { ...row, locked: false };
  });
}
const clearAttempts = (memberId: string) =>
  db()
    .updateTable('credentials')
    .set({ failedAttempts: 0, lockedUntil: null })
    .where('memberId', '=', memberId)
    .execute();
const auditFailure = (who: { householdId: string; memberId: string } | null, method: Method) =>
  withAuth(() => audit('sign_in_failed', who, { method }));

const totpFor = (base32: string): TOTP =>
  new TOTP({
    issuer: 'Loosely Planned',
    label: 'Loosely Planned',
    secret: Secret.fromBase32(base32),
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
  });
const totpContext = (memberId: string): string => `credentials.totp:${memberId}`;
/** An authenticator code, good once, or an unused recovery code. */
async function useSecondFactor(memberId: string, sealed: string, code: string): Promise<boolean> {
  const clean = code.replace(/[\s-]/g, '');
  if (/^\d{6}$/.test(clean)) {
    const delta = totpFor(openSealed(sealed, totpContext(memberId)).toString()).validate({ token: clean, window: 1 });
    if (delta === null) return false;
    const step = Math.floor(Date.now() / 30_000) + delta;
    const used = await db()
      .updateTable('credentials')
      .set({ totpLastStep: step })
      .where('memberId', '=', memberId)
      .where((eb) => eb.or([eb('totpLastStep', 'is', null), eb('totpLastStep', '<', step)]))
      .executeTakeFirst();
    return used.numUpdatedRows === 1n;
  }
  const spent = await db()
    .updateTable('recoveryCodes')
    .set({ usedAt: new Date() })
    .where('memberId', '=', memberId)
    .where('usedAt', 'is', null)
    .where('codeHash', '=', hashToken(`recovery:${memberId}:${clean.toLowerCase()}`))
    .executeTakeFirst();
  return spent.numUpdatedRows === 1n;
}
/** Password, then the second factor. Answers a wrong username and a wrong password alike, in the same time. */
async function provePassword(
  where: { username: string } | { memberId: string },
  password: string,
  code: string | undefined,
): Promise<{ memberId: string; householdId: string }> {
  const account = await takeAttempt(where);
  const right = await verifyPassword(password, account && !account.locked ? account.passwordHash : null);
  if (!account || account.locked || !right) {
    await auditFailure(account, 'password');
    throw WRONG();
  }
  return withAuth(async () => {
    const adult = account.role === 'owner' || account.role === 'adult';
    if (account.totpConfirmedAt && account.totpSecretSealed) {
      if (!code) {
        await clearAttemptOnce(account.memberId);
        return 'code' as const;
      }
      if (!(await useSecondFactor(account.memberId, account.totpSecretSealed, code))) return 'wrong' as const;
    } else if (
      adult &&
      (await db().selectFrom('passkeys').select('id').where('memberId', '=', account.memberId).executeTakeFirst())
    )
      return 'passkey' as const;
    await clearAttempts(account.memberId);
    return 'ok' as const;
  }).then(async (outcome) => {
    if (outcome === 'code') throw unauthorized('Enter the code from your authenticator app.', 'CODE_REQUIRED');
    if (outcome === 'passkey') throw unauthorized('Use your passkey to sign in.', 'PASSKEY_REQUIRED');
    if (outcome === 'wrong') {
      await auditFailure(account, 'password');
      throw WRONG();
    }
    return { memberId: account.memberId, householdId: account.householdId };
  });
}
/** A right password with the code still to come isn't a failure, but must not reset the count of wrong codes. */
const clearAttemptOnce = (memberId: string) =>
  db()
    .updateTable('credentials')
    .set((eb) => ({ failedAttempts: sql<number>`greatest(${eb.ref('failedAttempts')} - 1, 0)` }))
    .where('memberId', '=', memberId)
    .execute();

export async function signInWithPassword(
  input: { username: string; password: string; code?: string | undefined },
  userAgent?: string,
): Promise<NewSession> {
  const who = await provePassword({ username: input.username.trim().toLowerCase() }, input.password, input.code);
  return withAuth(() => startSession(who.memberId, 'password', userAgent, true));
}
export async function reauthWithPassword(
  ctx: Ctx,
  input: { password: string; code?: string | undefined },
): Promise<void> {
  await provePassword({ memberId: ctx.memberId }, input.password, input.code);
  await markReauthenticated(ctx);
}
const markReauthenticated = (ctx: Ctx): Promise<void> =>
  withAuth(async () => {
    await db()
      .updateTable('sessions')
      .set({ reauthenticatedAt: new Date() })
      .where('id', '=', ctx.session!.id)
      .execute();
    await audit('reauthenticated', ctx);
  });

export const startTotp = (ctx: Ctx): Promise<{ secret: string; uri: string }> =>
  withAuth(async () => {
    const row = await db()
      .selectFrom('credentials')
      .select(['totpConfirmedAt', 'username'])
      .where('memberId', '=', ctx.memberId)
      .executeTakeFirstOrThrow();
    if (row.totpConfirmedAt) throw conflict('An authenticator app is already set up. Remove it first.');
    const base32 = new Secret({ size: 20 }).base32;
    await db()
      .updateTable('credentials')
      .set({ totpSecretSealed: seal(base32, totpContext(ctx.memberId)), totpLastStep: null })
      .where('memberId', '=', ctx.memberId)
      .execute();
    const totp = totpFor(base32);
    totp.label = row.username ?? ctx.memberName;
    return { secret: base32, uri: totp.toString() };
  });
export const confirmTotp = (ctx: Ctx, code: string): Promise<{ recoveryCodes: string[] }> =>
  withAuth(async () => {
    const row = await db()
      .selectFrom('credentials')
      .select(['totpConfirmedAt', 'totpSecretSealed'])
      .where('memberId', '=', ctx.memberId)
      .executeTakeFirstOrThrow();
    if (row.totpConfirmedAt || !row.totpSecretSealed) throw conflict('Start setting up the authenticator app again.');
    if (!/^\d{6}$/.test(code.replace(/\s/g, '')) || !(await useSecondFactor(ctx.memberId, row.totpSecretSealed, code)))
      throw invalid("That code didn't match. Try the next one.", 'WRONG_CODE');
    const recoveryCodes = Array.from({ length: 10 }, () =>
      randomBytes(8)
        .toString('hex')
        .replace(/(.{4})(?!$)/g, '$1-'),
    );
    await db().deleteFrom('recoveryCodes').where('memberId', '=', ctx.memberId).execute();
    await db()
      .insertInto('recoveryCodes')
      .values(
        recoveryCodes.map((c) => ({
          memberId: ctx.memberId,
          codeHash: hashToken(`recovery:${ctx.memberId}:${c.replaceAll('-', '')}`),
        })),
      )
      .execute();
    await db()
      .updateTable('credentials')
      .set({ totpConfirmedAt: new Date() })
      .where('memberId', '=', ctx.memberId)
      .execute();
    await audit('totp.enabled', ctx);
    return { recoveryCodes };
  });
export const removeTotp = (ctx: Ctx): Promise<void> =>
  withAuth(async () => {
    await db()
      .updateTable('credentials')
      .set({ totpSecretSealed: null, totpConfirmedAt: null, totpLastStep: null })
      .where('memberId', '=', ctx.memberId)
      .execute();
    await db().deleteFrom('recoveryCodes').where('memberId', '=', ctx.memberId).execute();
    if (await lacksSecondFactor(ctx.memberId)) throw conflict('Add a passkey before you remove the authenticator app.');
    await audit('totp.disabled', ctx);
  });

/** End everything that acts as this person, except `keepSession`: other sign-ins, agents' tokens, open challenges. */
export async function revokeAccess(memberId: string, keepSession?: string): Promise<void> {
  let sessions = db()
    .updateTable('sessions')
    .set({ revokedAt: new Date() })
    .where('memberId', '=', memberId)
    .where('revokedAt', 'is', null);
  if (keepSession) sessions = sessions.where('id', '!=', keepSession);
  await sessions.execute();
  const clients = db()
    .selectFrom('mcpClients as c')
    .innerJoin('agents as a', 'a.id', 'c.agentId')
    .select('c.id')
    .where('a.memberId', '=', memberId);
  await db().deleteFrom('oauthTokens').where('mcpClientId', 'in', clients).execute();
  await db().deleteFrom('oauthCodes').where('mcpClientId', 'in', clients).execute();
  await db()
    .updateTable('mcpClients')
    .set({ revokedAt: new Date() })
    .where('id', 'in', clients)
    .where('revokedAt', 'is', null)
    .execute();
  await db().deleteFrom('authChallenges').where('memberId', '=', memberId).execute();
}
/** Every way in this person has, ended and deleted: a restore can't bring back what is gone. In the 'auth' scope. */
export async function endAccess(memberId: string): Promise<void> {
  await revokeAccess(memberId);
  for (const t of ['passkeys', 'recoveryCodes', 'invitations', 'credentials'] as const)
    await db().deleteFrom(t).where('memberId', '=', memberId).execute();
}
export async function changePassword(ctx: Ctx, password: string): Promise<void> {
  const row = await withAuth(() =>
    db().selectFrom('credentials').select('username').where('memberId', '=', ctx.memberId).executeTakeFirst(),
  );
  if (!row?.username) throw forbidden('This account has no password. Ask an adult to change your PIN.');
  checkPassword(password, row.username);
  const passwordHash = await hashPassword(password);
  await withAuth(async () => {
    await db().updateTable('credentials').set({ passwordHash }).where('memberId', '=', ctx.memberId).execute();
    await revokeAccess(ctx.memberId, ctx.session!.id);
    await audit('password.changed', ctx);
  });
}

// ── Passkeys ─────────────────────────────────────────────────────────────────────────
type ChallengeKind = 'register' | 'sign_in' | 'reauth';
async function saveChallenge(kind: ChallengeKind, memberId: string | null, challenge: string): Promise<string> {
  await db().deleteFrom('authChallenges').where('expiresAt', '<', new Date()).execute();
  return (
    await db()
      .insertInto('authChallenges')
      .values({ kind, memberId, challenge, expiresAt: new Date(Date.now() + 5 * 60_000) })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
}
/** Each challenge works once, whatever comes of it. */
const takeChallenge = (id: string, kind: ChallengeKind, memberId: string | null) =>
  withAuth(async () => {
    const row = await db()
      .deleteFrom('authChallenges')
      .where('id', '=', id)
      .where('kind', '=', kind)
      .where('expiresAt', '>', new Date())
      .where('memberId', memberId ? '=' : 'is', memberId)
      .returning('challenge')
      .executeTakeFirst();
    return row?.challenge ?? null;
  });
export const passkeyRegistrationOptions = (ctx: Ctx) =>
  withAuth(async () => {
    const existing = await db()
      .selectFrom('passkeys')
      .select(['credentialId', 'transports'])
      .where('memberId', '=', ctx.memberId)
      .execute();
    const options = await generateRegistrationOptions({
      rpName: 'Loosely Planned',
      rpID: rpId(),
      userName: ctx.memberName,
      userDisplayName: ctx.memberName,
      userID: new Uint8Array(Buffer.from(ctx.memberId.replaceAll('-', ''), 'hex')),
      attestationType: 'none',
      supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
      excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { challengeId: await saveChallenge('register', ctx.memberId, options.challenge), options };
  });
export async function registerPasskey(
  ctx: Ctx,
  input: { challengeId: string; response: RegistrationResponseJSON; label: string },
): Promise<void> {
  const failed = invalid("That passkey couldn't be added. Try again.", 'PASSKEY_FAILED');
  const expectedChallenge = await takeChallenge(input.challengeId, 'register', ctx.memberId);
  if (!expectedChallenge) throw failed;
  const result = await verifyRegistrationResponse({
    response: input.response,
    expectedChallenge,
    expectedOrigin: origin(),
    expectedRPID: rpId(),
    requireUserVerification: true,
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
  }).catch(() => null);
  if (!result?.verified) throw failed;
  const { credential } = result.registrationInfo;
  await withAuth(async () => {
    await db()
      .insertInto('passkeys')
      .values({
        memberId: ctx.memberId,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports ?? [],
        label: input.label,
      })
      .execute();
    await audit('passkey.added', ctx, { label: input.label });
  });
}
export const passkeySignInOptions = (ctx?: Ctx) =>
  withAuth(async () => {
    const own = ctx
      ? await db()
          .selectFrom('passkeys')
          .select(['credentialId', 'transports'])
          .where('memberId', '=', ctx.memberId)
          .execute()
      : [];
    const options = await generateAuthenticationOptions({
      rpID: rpId(),
      userVerification: 'required',
      allowCredentials: own.map((p) => ({ id: p.credentialId, transports: p.transports })),
    });
    return {
      challengeId: await saveChallenge(ctx ? 'reauth' : 'sign_in', ctx?.memberId ?? null, options.challenge),
      options,
    };
  });
async function provePasskey(
  input: { challengeId: string; response: AuthenticationResponseJSON },
  ctx?: Ctx,
): Promise<string> {
  const expectedChallenge = await takeChallenge(input.challengeId, ctx ? 'reauth' : 'sign_in', ctx?.memberId ?? null);
  const key =
    expectedChallenge &&
    (await withAuth(() =>
      db()
        .selectFrom('passkeys as p')
        .innerJoin('members as m', 'm.id', 'p.memberId')
        .selectAll('p')
        .where('p.credentialId', '=', String(input.response.id))
        .where('m.deletedAt', 'is', null)
        .executeTakeFirst(),
    ));
  const result =
    key &&
    (!ctx || key.memberId === ctx.memberId) &&
    (await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge,
      expectedOrigin: origin(),
      expectedRPID: rpId(),
      requireUserVerification: true,
      credential: {
        id: key.credentialId,
        publicKey: new Uint8Array(key.publicKey),
        counter: key.counter,
        transports: key.transports,
      },
    }).catch(() => null));
  if (!key || !result || !result.verified) {
    await auditFailure(null, 'passkey');
    throw WRONG();
  }
  await withAuth(() =>
    db()
      .updateTable('passkeys')
      .set({ counter: result.authenticationInfo.newCounter, lastUsedAt: new Date() })
      .where('id', '=', key.id)
      .execute(),
  );
  return key.memberId;
}
export async function signInWithPasskey(
  input: { challengeId: string; response: AuthenticationResponseJSON },
  userAgent?: string,
): Promise<NewSession> {
  const memberId = await provePasskey(input);
  return withAuth(() => startSession(memberId, 'passkey', userAgent, true));
}
export async function reauthWithPasskey(
  ctx: Ctx,
  input: { challengeId: string; response: AuthenticationResponseJSON },
): Promise<void> {
  await provePasskey(input, ctx);
  await markReauthenticated(ctx);
}
export const removePasskey = (ctx: Ctx, id: string): Promise<void> =>
  withAuth(async () => {
    await db().deleteFrom('passkeys').where('id', '=', id).where('memberId', '=', ctx.memberId).execute();
    if (await lacksSecondFactor(ctx.memberId))
      throw conflict('Set up an authenticator app or another passkey before you remove this one.');
    await audit('passkey.removed', ctx);
  });
export const securityOverview = (ctx: Ctx) =>
  withAuth(async () => {
    const [credentials, passkeys, sessions, devices] = await Promise.all([
      db()
        .selectFrom('credentials')
        .select(['username', 'totpConfirmedAt'])
        .where('memberId', '=', ctx.memberId)
        .executeTakeFirst(),
      db()
        .selectFrom('passkeys')
        .select(['id', 'label', 'createdAt', 'lastUsedAt'])
        .where('memberId', '=', ctx.memberId)
        .orderBy('createdAt')
        .execute(),
      db()
        .selectFrom('sessions')
        .select(['id', 'userAgent', 'method', 'createdAt', 'lastUsedAt'])
        .where('memberId', '=', ctx.memberId)
        .where('revokedAt', 'is', null)
        .where('expiresAt', '>', new Date())
        .orderBy('lastUsedAt', 'desc')
        .execute(),
      ctx.role === 'owner' || ctx.role === 'adult'
        ? db()
            .selectFrom('approvedDevices')
            .select(['id', 'label', 'createdAt', 'lastUsedAt'])
            .where('revokedAt', 'is', null)
            .orderBy('createdAt')
            .execute()
        : [],
    ]);
    return {
      username: credentials?.username ?? null,
      totp: !!credentials?.totpConfirmedAt,
      passkeys,
      sessions: sessions.map((s) => ({ ...s, current: s.id === ctx.session?.id })),
      devices,
    };
  });
export const revokeSession = (ctx: Ctx, id: string): Promise<void> =>
  withAuth(async () => {
    await db()
      .updateTable('sessions')
      .set({ revokedAt: new Date() })
      .where('id', '=', id)
      .where('memberId', '=', ctx.memberId)
      .execute();
  });

// ── Invitations and kids ─────────────────────────────────────────────────────────────
const adultOnly = (ctx: Ctx): void => {
  if (ctx.agent || (ctx.role !== 'owner' && ctx.role !== 'adult')) throw forbidden();
};
/**
 * An invitation for someone who already signs in replaces their password, passkeys and authenticator when it is used:
 * account recovery, which also lets whoever makes it become them. So it is asked for in so many words, logged, and they are told.
 */
export const invite = (ctx: Ctx, memberId: string, replace = false): Promise<{ url: string; expiresAt: Date }> =>
  withAuth(async () => {
    if (ctx.agent || ctx.access.settings !== 'all') throw forbidden();
    const member = await db()
      .selectFrom('members')
      .select(['id', 'role'])
      .where('id', '=', memberId)
      .where('householdId', '=', ctx.householdId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (!member) throw invalid('Choose someone in the household.');
    if (member.role === 'owner' || member.role === 'kid')
      throw invalid(
        member.role === 'kid' ? 'Kids sign in with a PIN. Set one instead.' : "The Owner can't be invited.",
      );
    const signsIn = !!(await db()
      .selectFrom('credentials')
      .select('memberId')
      .where('memberId', '=', memberId)
      .where('passwordHash', 'is not', null)
      .executeTakeFirst());
    if (signsIn && !replace)
      throw conflict(
        'They already sign in. A new invitation replaces their password, passkeys and authenticator app when it is used.',
        'REPLACES_SIGN_IN',
      );
    const token = newToken('lpi'),
      expiresAt = new Date(Date.now() + 72 * 3_600_000);
    await db().deleteFrom('invitations').where('memberId', '=', memberId).where('usedAt', 'is', null).execute();
    await db()
      .insertInto('invitations')
      .values({ memberId, tokenHash: hashToken(token), createdBy: ctx.memberId, expiresAt })
      .execute();
    await audit('member.invited', ctx, { memberId, replacesSignIn: signsIn });
    if (signsIn)
      await withScope({ kind: 'system', householdId: ctx.householdId }, () =>
        notify([memberId], {
          kind: 'system',
          title: `${ctx.memberName} made a new invitation for you`,
          body: 'Using it replaces your password, passkeys and authenticator app, and signs you out everywhere. If you didn’t ask for one, talk to them.',
          link: '/settings/account',
        }),
      );
    // In the fragment, so it never reaches a server log.
    return { url: `${origin()}/join#${token}`, expiresAt };
  });
/**
 * Emails an invitation just made: the link holds the token, which only the person who made it has, so it comes back
 * from their page. The mail server is asked after the checks' transaction ends.
 */
export async function emailInvite(ctx: Ctx, memberId: string, token: string, to: string): Promise<void> {
  const i = await withAuth(async () => {
    if (ctx.agent || ctx.access.settings !== 'all') throw forbidden();
    const row = await db()
      .selectFrom('invitations as i')
      .innerJoin('members as m', 'm.id', 'i.memberId')
      .innerJoin('households as h', 'h.id', 'm.householdId')
      .select(['i.expiresAt', 'm.name', 'h.name as household', 'h.timeZone'])
      .where('i.tokenHash', '=', hashToken(token))
      .where('i.memberId', '=', memberId)
      .where('m.householdId', '=', ctx.householdId)
      .where('m.deletedAt', 'is', null)
      .where('i.usedAt', 'is', null)
      .where('i.expiresAt', '>', new Date())
      .executeTakeFirst();
    if (!row)
      throw invalid('This invitation has been used, replaced or has expired. Make a new one.', 'INVITE_INVALID');
    const signsIn = !!(await db()
      .selectFrom('credentials')
      .select('memberId')
      .where('memberId', '=', memberId)
      .where('passwordHash', 'is not', null)
      .executeTakeFirst());
    return { ...row, signsIn };
  });
  await sendEmail(
    ctx.householdId,
    to,
    inviteEmail({
      to: i.name,
      from: ctx.memberName,
      household: i.household,
      url: `${origin()}/join#${token}`,
      expires: whenIn(i.expiresAt, i.timeZone),
      replacesSignIn: i.signsIn,
    }),
  );
  await withAuth(() => audit('member.invite_emailed', ctx, { memberId }));
}
/** Takes a new invitation, or a replacement one for someone who lost their way in. */
export async function acceptInvite(
  input: { token: string; username: string; password: string },
  userAgent?: string,
): Promise<NewSession> {
  const username = input.username.trim().toLowerCase();
  checkPassword(input.password, username);
  const passwordHash = await hashPassword(input.password);
  return withAuth(async () => {
    const row = await db()
      .updateTable('invitations')
      .set({ usedAt: new Date() })
      .where('tokenHash', '=', hashToken(input.token))
      .where('usedAt', 'is', null)
      .where('expiresAt', '>', new Date())
      .returning('memberId')
      .executeTakeFirst();
    if (!row) throw invalid('This invitation has been used or has expired. Ask for a new one.', 'INVITE_INVALID');
    const taken = await db()
      .selectFrom('credentials')
      .select('memberId')
      .where('username', '=', username)
      .where('memberId', '!=', row.memberId)
      .executeTakeFirst();
    if (taken) throw conflict('That username is taken. Choose another.', 'USERNAME_TAKEN');
    const replaced = await db()
      .selectFrom('credentials')
      .select('memberId')
      .where('memberId', '=', row.memberId)
      .where('passwordHash', 'is not', null)
      .executeTakeFirst();
    const who = await db()
      .selectFrom('members')
      .select('householdId')
      .where('id', '=', row.memberId)
      .executeTakeFirstOrThrow();
    if (replaced) await audit('member.sign_in_replaced', { householdId: who.householdId, memberId: row.memberId });
    await revokeAccess(row.memberId);
    await db().deleteFrom('passkeys').where('memberId', '=', row.memberId).execute();
    await db().deleteFrom('recoveryCodes').where('memberId', '=', row.memberId).execute();
    const fresh = {
      username,
      passwordHash,
      totpSecretSealed: null,
      totpConfirmedAt: null,
      totpLastStep: null,
      failedAttempts: 0,
      lockedUntil: null,
    };
    await db()
      .insertInto('credentials')
      .values({ memberId: row.memberId, ...fresh })
      .onConflict((oc) => oc.column('memberId').doUpdateSet(fresh))
      .execute();
    return startSession(row.memberId, 'invite', userAgent, true);
  });
}
export async function setKidPin(ctx: Ctx, memberId: string, pin: string): Promise<void> {
  adultOnly(ctx);
  if (!/^\d{6}$/.test(pin) || /^(\d)\1+$/.test(pin) || '01234567890 09876543210'.includes(pin))
    throw invalid('Use a 6-digit PIN that is not a simple run, like 123456.', 'WEAK_PIN');
  const pinHash = await hashPassword(pin);
  await withAuth(async () => {
    const kid = await db()
      .selectFrom('members')
      .select('id')
      .where('id', '=', memberId)
      .where('role', '=', 'kid')
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (!kid) throw invalid('Only kids sign in with a PIN.');
    await db()
      .insertInto('credentials')
      .values({ memberId, pinHash })
      .onConflict((oc) => oc.column('memberId').doUpdateSet({ pinHash, failedAttempts: 0, lockedUntil: null }))
      .execute();
    await revokeAccess(memberId);
    await audit('pin.set', ctx, { memberId });
  });
}
export const approveDevice = (ctx: Ctx, label: string): Promise<string> =>
  withAuth(async () => {
    adultOnly(ctx);
    const token = newToken('lpd');
    await db()
      .insertInto('approvedDevices')
      .values({ householdId: ctx.householdId, tokenHash: hashToken(token), label, approvedBy: ctx.memberId })
      .execute();
    await audit('device.approved', ctx, { label });
    return token;
  });
export const revokeDevice = (ctx: Ctx, id: string): Promise<void> =>
  withAuth(async () => {
    adultOnly(ctx);
    await db().updateTable('approvedDevices').set({ revokedAt: new Date() }).where('id', '=', id).execute();
    await audit('device.revoked', ctx, { id });
  });
const device = (token: string | undefined) =>
  token
    ? db()
        .selectFrom('approvedDevices')
        .select(['id', 'householdId'])
        .where('tokenHash', '=', hashToken(token))
        .where('revokedAt', 'is', null)
        .executeTakeFirst()
    : Promise.resolve(undefined);
/** The kids who can sign in on this device; nothing on a device no adult approved. */
export const kidsOnDevice = (deviceToken: string | undefined) =>
  withAuth(async () => {
    if (!(await device(deviceToken))) return [];
    return db()
      .selectFrom('members as m')
      .innerJoin('credentials as c', 'c.memberId', 'm.id')
      .select(['m.id', 'm.name', 'm.tint'])
      .where('m.role', '=', 'kid')
      .where('m.deletedAt', 'is', null)
      .where('c.pinHash', 'is not', null)
      .orderBy('m.name')
      .execute();
  });
export async function signInWithPin(
  deviceToken: string | undefined,
  memberId: string,
  pin: string,
  userAgent?: string,
): Promise<NewSession> {
  const approved = await withAuth(() => device(deviceToken));
  if (!approved) throw forbidden('Ask an adult to approve this device first.');
  const account = await takeAttempt({ memberId });
  const right = await verifyPassword(
    pin,
    account && !account.locked && account.role === 'kid' ? account.pinHash : null,
  );
  if (!account || !right) {
    await auditFailure(account, 'pin');
    throw WRONG();
  }
  return withAuth(async () => {
    await clearAttempts(account.memberId);
    await db().updateTable('approvedDevices').set({ lastUsedAt: new Date() }).where('id', '=', approved.id).execute();
    return startSession(account.memberId, 'pin', userAgent, false);
  });
}
export const sweepAuth = (): Promise<void> =>
  withAuth(async () => {
    const old = new Date(Date.now() - 30 * 86_400_000);
    await db()
      .deleteFrom('sessions')
      .where((eb) => eb.or([eb('expiresAt', '<', old), eb('revokedAt', '<', old)]))
      .execute();
    await db().deleteFrom('authChallenges').where('expiresAt', '<', new Date()).execute();
    await db().deleteFrom('oauthTokens').where('expiresAt', '<', old).execute();
    await db().deleteFrom('oauthCodes').where('expiresAt', '<', new Date()).execute();
    // Clients that registered but nobody ever connected.
    await db()
      .deleteFrom('oauthClients')
      .where('createdAt', '<', new Date(Date.now() - 86_400_000))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('mcpClients')
              .select('mcpClients.id')
              .whereRef('mcpClients.oauthClientId', '=', 'oauthClients.id'),
          ),
        ),
      )
      .execute();
  });
