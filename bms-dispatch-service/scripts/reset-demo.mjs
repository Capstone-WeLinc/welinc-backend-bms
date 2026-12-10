// Spec bms/0078: empties dispatch's data before a seed, so a reseed starts clean. The crew from
// people.json stays, with their edits cleared; everyone else goes. Runs as the first step of
// `npm run seed:reset`.
import { assertSeedAllowed } from './seed-guard.mjs';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const KEEP = ['_prisma_migrations', 'drivers', 'helpers'];

assertSeedAllowed();
const { people } = JSON.parse(await readFile(new URL('../prisma/seeds/people.json', import.meta.url), 'utf8'));
const ids = (group) => people.filter((person) => person.group === group).map((person) => person.id);
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  const { rows } = await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'");
  const empty = rows.map((row) => row.tablename).filter((name) => !KEEP.includes(name));
  // No CASCADE: a kept table that points at an emptied one stops the reset instead of losing rows.
  if (empty.length) await db.query(`TRUNCATE TABLE ${empty.map((name) => `"${name}"`).join(', ')}`);
  const sequences = await db.query("SELECT sequencename FROM pg_sequences WHERE schemaname='public'");
  for (const { sequencename } of sequences.rows) await db.query(`ALTER SEQUENCE "${sequencename}" RESTART`);
  await db.query('DELETE FROM drivers WHERE user_id IS NULL OR NOT (user_id = ANY($1::uuid[]))', [ids('driver')]);
  await db.query('DELETE FROM helpers WHERE user_id IS NULL OR NOT (user_id = ANY($1::uuid[]))', [ids('helper')]);
  await db.query(`UPDATE drivers SET crew_status='Available', license_type='Professional', license_expiry=NULL,
    address=NULL, emergency_name=NULL, emergency_contact=NULL, is_active=true, deleted_at=NULL, updated_at=now()`);
  await db.query("UPDATE helpers SET crew_status='Available', emergency_name=NULL, emergency_contact=NULL, is_active=true, updated_at=now()");
  await db.query('COMMIT');
  console.log(`Dispatch reset: emptied ${empty.length} tables; crew kept.`);
} catch (error) {
  await db.query('ROLLBACK');
  console.error('BMS demo reset failed: ' + (error.code ?? 'DATABASE_ERROR'));
  process.exitCode = 1;
} finally {
  await db.end();
}
