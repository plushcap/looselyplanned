import {
  argon2,
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { secret } from './config.ts';

/**
 * Encryption at rest. Each value gets its own random 256-bit key (the data key), which is
 * wrapped with a key derived from the data_encryption_key Docker secret: the database alone
 * opens nothing. Everything here is symmetric (AES-256-GCM, HKDF-SHA-512), which quantum
 * computers don't break. Public-key steps, which they would, use post-quantum algorithms:
 * see backup/format.ts.
 */
const VERSION = 'lp1';
const derived = new Map<string, Buffer>();
function deriveKey(purpose: string): Buffer {
  let key = derived.get(purpose);
  if (!key) {
    key = Buffer.from(hkdfSync('sha512', secret('data_encryption_key'), 'looselyplanned', purpose, 32));
    derived.set(purpose, key);
  }
  return key;
}
export const deriveSeed = (purpose: string): Buffer => deriveKey(purpose);

function gcmSeal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
function gcmOpen(key: Buffer, sealed: Buffer, aad: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(
    Buffer.from(aad),
  );
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}

/**
 * Seal a value for one place: `context` (the column and the row's id) is authenticated, so a
 * sealed value copied to another row or column doesn't open.
 */
export function seal(plain: string | Buffer, context: string): string {
  const dataKey = randomBytes(32);
  const wrapped = gcmSeal(deriveKey('wrap'), dataKey, `${VERSION}|${context}|key`);
  const body = gcmSeal(dataKey, Buffer.from(plain), `${VERSION}|${context}`);
  return [VERSION, wrapped.toString('base64url'), body.toString('base64url')].join('.');
}
export function openSealed(sealed: string, context: string): Buffer {
  const [version, wrapped, body] = sealed.split('.');
  if (version !== VERSION || !wrapped || !body) throw new Error('Not a sealed value');
  const dataKey = gcmOpen(deriveKey('wrap'), Buffer.from(wrapped, 'base64url'), `${VERSION}|${context}|key`);
  return gcmOpen(dataKey, Buffer.from(body, 'base64url'), `${VERSION}|${context}`);
}
/** A file's bytes under its own key, which the documents row keeps sealed. */
/** Seal a file as gcmSeal does, written a piece at a time: one can be too large to hold twice. Its tag, known last, goes first. */
export async function sealFileTo(to: FileHandle, key: Buffer, plain: Buffer, storageKey: string): Promise<void> {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(`file|${storageKey}`)),
    piece = 1024 * 1024;
  await to.writeFile(Buffer.alloc(28));
  for (let at = 0; at < plain.length; at += piece) await to.writeFile(cipher.update(plain.subarray(at, at + piece)));
  await to.writeFile(cipher.final());
  await to.write(Buffer.concat([iv, cipher.getAuthTag()]), 0, 28, 0);
}
export const openFile = (key: Buffer, sealed: Buffer, storageKey: string): Buffer =>
  gcmOpen(key, sealed, `file|${storageKey}`);

// ── Passwords: Argon2id ───────────────────────────────────────────────────────────────
const argon2Async = promisify(argon2);
const PARAMS = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };
const hashWith = (text: string, nonce: Buffer): Promise<Buffer> =>
  argon2Async('argon2id', {
    message: Buffer.from(text.normalize('NFKC')),
    nonce,
    secret: deriveKey('password-pepper'),
    ...PARAMS,
  }) as Promise<Buffer>;
export async function hashPassword(text: string): Promise<string> {
  const nonce = randomBytes(16);
  return `argon2id$v1$${nonce.toString('base64url')}$${(await hashWith(text, nonce)).toString('base64url')}`;
}
const NO_ACCOUNT = `argon2id$v1$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(32).toString('base64url')}`;
/** Takes the same time with no stored hash, so a sign-in doesn't tell which usernames exist. */
export async function verifyPassword(text: string, stored: string | null | undefined): Promise<boolean> {
  const [, , nonce, hash] = (stored ?? NO_ACCOUNT).split('$');
  const actual = await hashWith(text, Buffer.from(nonce ?? '', 'base64url'));
  const expected = Buffer.from(hash ?? '', 'base64url');
  return expected.length === actual.length && timingSafeEqual(expected, actual) && stored != null;
}

// ── Tokens: random, and kept only as a keyed hash ─────────────────────────────────────
export const newToken = (prefix: string): string => `${prefix}_${randomBytes(32).toString('base64url')}`;
export const hashToken = (token: string): string =>
  createHmac('sha256', secret('token_hash_key')).update(token).digest('base64url');
export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
