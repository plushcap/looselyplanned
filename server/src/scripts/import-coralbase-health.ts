/** node dist/scripts/import-coralbase-health.js <export folder> [--as <member name>] [--dry-run] */
import { parseArgs } from 'node:util';
import { loadCtx } from '../auth/service.ts';
import { db, withAuth, withScope } from '../db/db.ts';
import { importCoralbaseHealth, readExport, type ImportReport } from '../services/coralbase-health.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { as: { type: 'string' }, 'dry-run': { type: 'boolean' } },
});
const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};
const [dir] = positionals;
if (!dir) fail('Usage: import-coralbase-health <export folder> [--as <member name>] [--dry-run]');
const { data, mapping, files } = await readExport(dir!).catch((err: unknown) =>
  fail(`The export can't be read: ${err instanceof Error ? err.message : 'unknown error'}`),
);
// The Owner by default: the import keeps only what the person it runs as may keep.
const who = await withAuth(() => {
  let q = db().selectFrom('members').select('id').where('deletedAt', 'is', null);
  q = values.as ? q.where('name', '=', values.as) : q.where('role', '=', 'owner');
  return q.execute();
});
if (who.length !== 1) fail(values.as ? `There is no one member named ${values.as}.` : 'There is no Owner here yet.');
const ctx = (await withAuth(() => loadCtx(who[0]!.id))) ?? fail('That member can’t sign in.');
class DryRun extends Error {
  report: ImportReport;
  constructor(report: ImportReport) {
    super('dry run');
    this.report = report;
  }
}
let report: ImportReport;
try {
  report = await withScope({ kind: 'member', householdId: ctx.householdId, memberId: ctx.memberId }, async () => {
    const r = await importCoralbaseHealth(ctx, data, mapping, files);
    if (values['dry-run']) throw new DryRun(r);
    return r;
  });
} catch (err) {
  if (!(err instanceof DryRun)) fail(`Nothing was imported: ${err instanceof Error ? err.message : 'unknown error'}`);
  report = (err as DryRun).report;
}
process.stdout.write(
  `${values['dry-run'] ? 'Checked, and nothing kept' : 'Imported'}.\n` +
    `Added: ${JSON.stringify(report.added)}\nAlready here: ${JSON.stringify(report.kept)}\n` +
    `Contacts made: ${report.contactsMade}\n${report.problems.map((p) => `- ${p}\n`).join('')}`,
);
process.exit(0);
