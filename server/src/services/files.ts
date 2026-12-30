import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { config } from '../core/config.ts';
import { openFile, sealFile, deriveSeed } from '../core/crypto.ts';
import { AppError, invalid } from '../core/errors.ts';

/** Files on disk are sealed, each with its own key, under a random name in two-letter folders. */
const pathOf = (key: string): string => {
  if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error('Bad storage key');
  return join(config().FILES_PATH, key.slice(-2), key);
};
export async function store(
  plain: Buffer,
  storageKey: string = randomUUID(),
  key: Buffer = randomBytes(32),
): Promise<{ storageKey: string; key: Buffer }> {
  const path = pathOf(storageKey);
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  await writeFile(path, sealFile(key, plain, storageKey), { mode: 0o600, flag: 'wx', flush: true });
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
// Two pictures at a time: one of the largest allowed takes some 400 MB to open.
let free = 2;
const waiting: (() => void)[] = [];
async function oneOfTwo<T>(work: () => Promise<T>): Promise<T> {
  if (free > 0) free--;
  else
    await new Promise<void>((go) => {
      waiting.push(go);
    });
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else free++;
  }
}
const LIMITS = { limitInputPixels: 100_000_000, failOn: 'error' } as const;
/** JPEG, PNG and WebP are written again without their metadata: a phone's says where it was taken. HEIC can't be rewritten here, so it is kept as it came. */
export async function prepareUpload(plain: Buffer): Promise<{ bytes: Buffer; mime: string }> {
  if (!plain.length) throw invalid('That file is empty.');
  if (plain.length > config().MAX_UPLOAD_MB * 1024 * 1024)
    throw new AppError(413, 'FILE_TOO_LARGE', `Files can be up to ${config().MAX_UPLOAD_MB} MB.`);
  const mime = sniff(plain);
  if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') return { bytes: plain, mime };
  const image = sharp(plain, LIMITS).rotate();
  const bytes = await oneOfTwo(() =>
    (mime === 'image/png'
      ? image.png()
      : mime === 'image/webp'
        ? image.webp({ quality: 90 })
        : image.jpeg({ quality: 92 })
    ).toBuffer(),
  ).catch(() => {
    throw invalid("That image can't be read. It may be damaged.");
  });
  return { bytes, mime };
}
/** What a photo is cut to: the size the app shows at 2x, and one for lists. */
const PHOTO = {
  person: { large: [512, 512], small: [96, 96] },
  car: { large: [1440, 900], small: [256, 160] },
} as const;
export async function storePhoto(plain: Buffer, of: keyof typeof PHOTO = 'person'): Promise<string> {
  if (!sniff(plain).startsWith('image/')) throw invalid('Choose a photo: JPEG, PNG or WebP.');
  const cut = ([width, height]: readonly [number, number]) =>
    sharp(plain, LIMITS).rotate().resize(width, height, { fit: 'cover' }).webp({ quality: 85 }).toBuffer();
  const [large, small]: Buffer[] = await oneOfTwo(() =>
    Promise.all([cut(PHOTO[of].large), cut(PHOTO[of].small)]),
  ).catch(() => {
    throw invalid("That image can't be read. Try a JPEG or PNG.");
  });
  const storageKey = randomUUID(),
    size = Buffer.alloc(4);
  size.writeUInt32BE(small!.length);
  await store(Buffer.concat([size, small!, large!]), storageKey, photoKey(storageKey));
  return storageKey;
}
export async function loadPhoto(storageKey: string, size: 'small' | 'large'): Promise<Buffer> {
  const both = await load(storageKey, photoKey(storageKey)),
    split = 4 + both.readUInt32BE(0);
  return size === 'small' ? both.subarray(4, split) : both.subarray(split);
}
