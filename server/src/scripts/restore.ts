/** node dist/scripts/restore.js <file> --identity-file key.txt [--verify] [--signer mldsa65:…] | --decrypted bundle.tar */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { isSignerId, parseIdentityFile } from '../backup/format.ts';
import { restoreBackup } from '../backup/service.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'identity-file': { type: 'string' },
    decrypted: { type: 'boolean' },
    verify: { type: 'boolean' },
    signer: { type: 'string', multiple: true },
    yes: { type: 'boolean' },
  },
});
const [file] = positionals;
const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};
if (!file || (!values['identity-file'] && !values.decrypted))
  fail(
    'Usage: restore <backup.tar.age> --identity-file <key.txt> [--verify] [--signer <id>]\n       restore <bundle.tar> --decrypted [--verify]',
  );
if (values.signer?.some((s) => !isSignerId(s)))
  fail("A signer looks like mldsa65:… (the backup's refusal message shows it).");
if (!values.verify && !values.yes)
  fail('A restore replaces all data on this server. Add --yes to go ahead, or --verify to only check the backup.');
try {
  const result = await restoreBackup(file!, {
    ...(values['identity-file']
      ? { key: { identities: parseIdentityFile(await readFile(values['identity-file'], 'utf8')) } }
      : {}),
    decrypted: !!values.decrypted,
    verifyOnly: !!values.verify,
    signers: values.signer ?? [],
    onPhase: (p) => process.stdout.write(`${p}…\n`),
  });
  process.stdout.write(
    `${values.verify ? 'The backup is good' : 'Restored'}: ${result.manifest.backupId}, ${result.files} files.${result.previousDatabase ? ` The data it replaced is in the database ${result.previousDatabase}. Restart the app, then sign in again.` : ''}\n`,
  );
  process.exit(0);
} catch (error) {
  fail((error as Error).message);
}
