import { migrate } from '../db/migrate.ts';
const applied = await migrate();
process.stdout.write(applied.length ? `Applied ${applied.join(', ')}\n` : 'No migrations to apply\n');
