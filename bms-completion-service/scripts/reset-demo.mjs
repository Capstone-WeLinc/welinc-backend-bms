// Spec bms/0078: empties completion's data before a seed, so a reseed starts clean. Runs as the
// first step of `npm run seed:reset`.
import { assertSeedAllowed } from './seed-guard.mjs';
import pg from 'pg';

const KEEP = ['_prisma_migrations'];

assertSeedAllowed();
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  const { rows } = await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'");
  const empty = rows.map((row) => row.tablename).filter((name) => !KEEP.includes(name));
  if (empty.length) await db.query(`TRUNCATE TABLE ${empty.map((name) => `"${name}"`).join(', ')}`);
  const sequences = await db.query("SELECT sequencename FROM pg_sequences WHERE schemaname='public'");
  for (const { sequencename } of sequences.rows) await db.query(`ALTER SEQUENCE "${sequencename}" RESTART`);
  await db.query('COMMIT');
  console.log(`Completion reset: emptied ${empty.length} tables.`);
} catch (error) {
  await db.query('ROLLBACK');
  console.error('BMS demo reset failed: ' + (error.code ?? 'DATABASE_ERROR'));
  process.exitCode = 1;
} finally {
  await db.end();
}
