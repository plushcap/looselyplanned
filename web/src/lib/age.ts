/**
 * Backup keys, in the browser. A private key never leaves it: to check a backup, the
 * key opens the file's header here, and only that one file's own key goes to the server.
 *
 * The age library's error messages are never shown or kept: one of them repeats the private key.
 */
export class KeyProblem extends Error {}
const library = () => import('age-encryption');

export async function makeKeyPair(): Promise<{ recipient: string; fileText: string }> {
  const age = await library();
  const identity = await age.generateHybridIdentity();
  const recipient = await age.identityToRecipient(identity);
  return { recipient, fileText: `# created: ${new Date().toISOString()}\n# public key: ${recipient}\n${identity}\n` };
}
export function identitiesIn(text: string): string[] {
  const keys = text.match(/AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{58}/g) ?? [];
  if (!keys.length)
    throw new KeyProblem('That isn’t a backup private key. The file has a line starting AGE-SECRET-KEY-.');
  return keys;
}
export async function fileKeyFrom(header: Uint8Array, identities: string[]): Promise<string> {
  const age = await library();
  const d = new age.Decrypter();
  try {
    for (const i of identities) d.addIdentity(i);
  } catch {
    throw new KeyProblem('That private key has a typo, or part of it is missing.');
  }
  let key: Uint8Array | null;
  try {
    key = await d.decryptHeader(header);
  } catch {
    throw new KeyProblem('That key doesn’t open this backup.');
  }
  if (!key) throw new KeyProblem('That key doesn’t open this backup.');
  return btoa(String.fromCharCode(...key));
}
export function saveText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
