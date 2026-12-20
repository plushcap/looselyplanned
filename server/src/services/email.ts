import nodemailer from 'nodemailer';
import type { Ctx } from '../core/context.ts';
import { openSealed, seal } from '../core/crypto.ts';
import { AppError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { db, withScope } from '../db/db.ts';
import { audit } from './audit.ts';
import { type Email, testEmail } from './email-templates.ts';

/**
 * Email over SMTP: the Owner enters the server in Settings › Email, and the settings, password
 * included, are sealed in system_settings. Any provider that speaks SMTP works. Mail is sent outside any transaction:
 * the settings are read in a short one first.
 */
const KEY = 'smtp',
  CONTEXT = 'system_settings:smtp';

export interface SmtpSettings {
  host: string;
  port: number;
  /** Empty for a relay that takes mail without signing in. */
  username: string;
  password: string;
  fromAddress: string;
  fromName: string;
}
export type SmtpInput = Omit<SmtpSettings, 'password'> & { password?: string | undefined };

const system = <T>(householdId: string, fn: () => Promise<T>): Promise<T> =>
  withScope({ kind: 'system', householdId }, fn);

async function readSettings(): Promise<SmtpSettings | null> {
  const row = await db().selectFrom('systemSettings').select('value').where('key', '=', KEY).executeTakeFirst();
  return row
    ? (JSON.parse(openSealed((row.value as { sealed: string }).sealed, CONTEXT).toString()) as SmtpSettings)
    : null;
}

/** What the settings page shows: never the password. */
export const emailStatus = (householdId: string) =>
  system(householdId, async () => {
    const s = await readSettings();
    return s
      ? {
          configured: true as const,
          host: s.host,
          port: s.port,
          username: s.username,
          hasPassword: s.password !== '',
          fromAddress: s.fromAddress,
          fromName: s.fromName,
        }
      : { configured: false as const };
  });

export const saveEmailSettings = (ctx: Ctx, input: SmtpInput): Promise<void> =>
  system(ctx.householdId, async () => {
    const saved = await readSettings();
    // An empty password keeps the saved one, unless the server or sign-in changed: then it is asked for again.
    const keeps =
      !input.password &&
      saved &&
      saved.username === input.username &&
      saved.host === input.host &&
      saved.port === input.port;
    const password = input.username ? input.password || (keeps ? saved.password : '') : '';
    if (input.username && !password)
      throw new AppError(400, 'INVALID', 'Enter the password for that username.', { field: 'password' });
    const settings: SmtpSettings = { ...input, password };
    const value = JSON.stringify({ sealed: seal(JSON.stringify(settings), CONTEXT) });
    await db()
      .insertInto('systemSettings')
      .values({ key: KEY, value })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value, updatedAt: new Date() }))
      .execute();
    await audit('email.configured', ctx, { host: input.host, port: input.port });
  });

export const removeEmailSettings = (ctx: Ctx): Promise<void> =>
  system(ctx.householdId, async () => {
    await db().deleteFrom('systemSettings').where('key', '=', KEY).execute();
    await audit('email.removed', ctx);
  });

/**
 * A mail failure as a log line carries it: nodemailer's code, the SMTP command and the server's reply code. Never the
 * error's message or the reply's text, which quote the recipient's address and whatever the server said.
 */
export function mailErrorFields(error: unknown): Record<string, string | number> {
  const e = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const fields: Record<string, string | number> = { name: error instanceof Error ? error.name : typeof error };
  if (typeof e['code'] === 'string' && /^E[A-Z0-9_]+$/.test(e['code'])) fields['code'] = e['code'];
  if (typeof e['command'] === 'string' && /^[A-Z][A-Z ]{0,19}$/.test(e['command'])) fields['command'] = e['command'];
  if (typeof e['responseCode'] === 'number' && Number.isInteger(e['responseCode']))
    fields['responseCode'] = e['responseCode'];
  return fields;
}

/** Why a send failed, in words for the person: what to check, never the server's own reply. */
export function mailFailureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'EAUTH':
    case 'ENOAUTH':
      return 'The mail server refused the sign-in. Check the SMTP username and password in Settings › Email.';
    case 'ECONNECTION':
    case 'ECONNREFUSED':
    case 'ETIMEDOUT':
    case 'ESOCKET':
    case 'EDNS':
    case 'ENOTFOUND':
    case 'ETLS':
      return 'Couldn’t connect to the mail server. Check the SMTP host and port in Settings › Email.';
    case 'EENVELOPE':
      return 'The mail server refused the address. Check it and try again.';
    default:
      return 'The email couldn’t be sent. The server log has the details.';
  }
}

export const notSetUp = (): AppError =>
  new AppError(409, 'EMAIL_NOT_SET_UP', 'Email isn’t set up yet. The Owner sets it up in Settings › Email.');

type Transport = Pick<ReturnType<typeof nodemailer.createTransport>, 'sendMail' | 'close'>;
let makeTransport = (s: SmtpSettings): Transport =>
  nodemailer.createTransport({
    host: s.host,
    port: s.port,
    // Implicit TLS on 465, else STARTTLS, which must succeed: nothing, the password least of all, goes in the clear.
    secure: s.port === 465,
    requireTLS: s.port !== 465,
    tls: { minVersion: 'TLSv1.2' },
    ...(s.username ? { auth: { user: s.username, pass: s.password } } : {}),
    // nodemailer waits minutes by default for a server that stops answering.
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
/** For tests: a stand-in for the mail server. */
export const setEmailTransport = (f: (s: SmtpSettings) => Transport): void => {
  makeTransport = f;
};

/**
 * Send one email. Call it outside a transaction: it reads the settings in one of its own, then waits on the mail server.
 * A failure is an AppError written for people; the log has the codes.
 */
export async function sendEmail(householdId: string, to: string, email: Email): Promise<void> {
  const settings = await system(householdId, readSettings);
  if (!settings) throw notSetUp();
  const transport = makeTransport(settings);
  try {
    await transport.sendMail({
      // As an object, so nodemailer quotes and encodes the name: in a string, a quote in it could change the address.
      from: { name: settings.fromName, address: settings.fromAddress },
      to,
      subject: email.subject,
      text: email.text,
      html: email.html,
    });
    logger.info({ template: email.template }, 'Email sent');
  } catch (error) {
    logger.warn({ mailError: mailErrorFields(error), template: email.template }, 'Email not sent');
    throw new AppError(502, 'EMAIL_FAILED', mailFailureReason(error));
  } finally {
    transport.close();
  }
}

/** A test email from the settings page, to the address the Owner gives. */
export async function sendTestEmail(ctx: Ctx, to: string): Promise<void> {
  const { name } = await system(ctx.householdId, () =>
    db().selectFrom('households').select('name').where('id', '=', ctx.householdId).executeTakeFirstOrThrow(),
  );
  await sendEmail(ctx.householdId, to, testEmail(name));
}
