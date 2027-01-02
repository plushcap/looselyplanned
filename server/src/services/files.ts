import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { config } from '../core/config.ts';
import { openFile, sealFileTo, deriveSeed } from '../core/crypto.ts';
import type { Ctx } from '../core/context.ts';
import { AppError, invalid } from '../core/errors.ts';
import { turns } from '../core/turns.ts';
import { onRollback } from '../db/db.ts';

/** Files on disk are sealed, each with its own key, under a random name in two-letter folders. */
const pathOf = (key: string): string => {
  if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error('Bad storage key');
  return join(config().FILES_PATH, key.slice(-2), key);
};
/** Left free on the disk, which the database often shares: a full one stops everything. */
const RESERVE = 1024 ** 3;
/** Seal and write a file for a row about to be saved, inside its transaction: one that rolls back takes the file with it. */
export async function store(
  plain: Buffer,
  storageKey: string = randomUUID(),
  key: Buffer = randomBytes(32),
): Promise<{ storageKey: string; key: Buffer }> {
  const path = pathOf(storageKey),
    folder = join(path, '..');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize - plain.length < RESERVE)
    throw new AppError(507, 'DISK_FULL', 'The server is almost out of space for files. Tell the Owner.');
  onRollback(() => discard(storageKey));
  const file = await open(path, 'wx', 0o600);
  try {
    await sealFileTo(file, key, plain, storageKey);
    await file.sync();
  } finally {
    await file.close();
  }
  return { storageKey, key };
}
export const load = async (storageKey: string, key: Buffer): Promise<Buffer> =>
  openFile(key, await readFile(pathOf(storageKey)), storageKey);
export const discard = (storageKey: string): Promise<void> => rm(pathOf(storageKey), { force: true });
const photoKey = (storageKey: string): Buffer => deriveSeed(`photo:${storageKey}`);

const starts = (b: Buffer, hex: string, at = 0): boolean => b.subarray(at, at + hex.length / 2).toString('hex') === hex;
/** What a file is, from its bytes: never from its name or what the browser said. */
export function sniff(b: Buffer): string {
  if (starts(b, '255044462d')) return 'application/pdf';
  if (starts(b, 'ffd8ff')) return 'image/jpeg';
  if (starts(b, '89504e470d0a1a0a')) return 'image/png';
  if (starts(b, '52494646') && starts(b, '57454250', 8)) return 'image/webp';
  if (starts(b, '66747970', 4) && /^(heic|heix|mif1|hevc)/.test(b.subarray(8, 12).toString('latin1')))
    return 'image/heic';
  if (starts(b, '504b0304')) return 'application/zip';
  return 'application/octet-stream';
}
// Two pictures at a time: one of the largest allowed takes some 400 MB to open. A person's own wait in their own line, so
// many at once from one of them hold up nobody else's, and only so many do, since each is held whole meanwhile.
const busy = () =>
    new AppError(503, 'BUSY', 'The server is still busy with your other pictures. Try again in a minute.'),
  ofOne = turns(2, 20, busy),
  ofAll = turns(2, Infinity, busy);
async function openPicture<T>(memberId: string, work: () => Promise<T>): Promise<T> {
  const mine = await ofOne(memberId);
  try {
    const done = await ofAll('all');
    try {
      return await work();
    } finally {
      done();
    }
  } finally {
    mine();
  }
}
/** Only a picture that can't be read is the sender's to fix. */
const unreadable =
  (message: string) =>
  (error: unknown): never => {
    throw error instanceof AppError ? error : invalid(message);
  };
/** A file that passed prepareUpload, which every one kept has to: ready to store, and what it is. */
export interface Upload {
  readonly bytes: Buffer;
  readonly mime: string;
  readonly [prepared]: true;
}
declare const prepared: unique symbol;
const LIMITS = { limitInputPixels: 100_000_000, failOn: 'error' } as const;
/**
 * JPEG, PNG and WebP are written again without their metadata: a phone's says where it was taken. HEIC can't be
 * rewritten here, so it is kept as it came. It takes seconds and may wait its turn, so it runs before the transaction that saves the file, never inside one.
 */
export async function prepareUpload({ memberId }: Pick<Ctx, 'memberId'>, plain: Buffer): Promise<Upload> {
  if (!plain.length) throw invalid('That file is empty.');
  if (plain.length > config().MAX_UPLOAD_MB * 1024 * 1024)
    throw new AppError(413, 'FILE_TOO_LARGE', `Files can be up to ${config().MAX_UPLOAD_MB} MB.`);
  const mime = sniff(plain);
  if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') return { bytes: plain, mime } as Upload;
  const image = sharp(plain, LIMITS).rotate();
  const bytes = await openPicture(memberId, () =>
    (mime === 'image/png'
      ? image.png()
      : mime === 'image/webp'
        ? image.webp({ quality: 90 })
        : image.jpeg({ quality: 92 })
    ).toBuffer(),
  ).catch(unreadable("That image can't be read. It may be damaged."));
  return { bytes, mime } as Upload;
}
export interface Photo {
  large: Buffer;
  small: Buffer;
}
/** What a photo is cut to: the size the app shows at 2x, and one for lists. */
const PHOTO = {
  person: { large: [512, 512], small: [96, 96] },
  car: { large: [1440, 900], small: [256, 160] },
} as const;
/** Cut a photo to those sizes. As prepareUpload, before the transaction that keeps it. */
export async function cutPhoto(
  { memberId }: Pick<Ctx, 'memberId'>,
  plain: Buffer,
  of: keyof typeof PHOTO,
): Promise<Photo> {
  if (!sniff(plain).startsWith('image/')) throw invalid('Choose a photo: JPEG, PNG or WebP.');
  const cut = ([width, height]: readonly [number, number]) =>
    sharp(plain, LIMITS).rotate().resize(width, height, { fit: 'cover' }).webp({ quality: 85 }).toBuffer();
  const [large, small]: Buffer[] = await openPicture(memberId, () =>
    Promise.all([cut(PHOTO[of].large), cut(PHOTO[of].small)]),
  ).catch(unreadable("That image can't be read. Try a JPEG or PNG."));
  return { large: large!, small: small! };
}
export async function storePhoto({ large, small }: Photo): Promise<string> {
  const storageKey = randomUUID(),
    size = Buffer.alloc(4);
  size.writeUInt32BE(small.length);
  await store(Buffer.concat([size, small, large]), storageKey, photoKey(storageKey));
  return storageKey;
}
export async function loadPhoto(storageKey: string, size: 'small' | 'large'): Promise<Buffer> {
  const both = await load(storageKey, photoKey(storageKey)),
    split = 4 + both.readUInt32BE(0);
  return size === 'small' ? both.subarray(4, split) : both.subarray(split);
}
