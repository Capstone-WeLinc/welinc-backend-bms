// Spec bms/0039: price the add-ons of post-service records saved before add-ons were priced.
// Records saved since then store their add-ons with prices; older ones only have the names, so
// their totals left the add-ons out. Safe to run again: it only touches records without prices.
// updated_at is left alone, so a driver's saved version on the phone stays valid.
import { internal, reportSeedFailure, seedError } from './demo-common.mjs';
import pg from 'pg';

/** The same loose match as the service: case, spaces and "×" against "x". */
const nameKey = (name) => String(name).normalize('NFKC').toLowerCase().replace(/×/g, 'x').replace(/\s+/g, '');

async function main() {
  const catalog = await internal(process.env.BOOKING_API_URL, '/internal/booking/protective-materials');
  if (!Array.isArray(catalog) || !catalog.length) throw seedError('PROTECTIVE_MATERIALS_CATALOG_EMPTY');
  const byName = new Map(catalog.map((item) => [nameKey(item.name), { name: item.name, price: Number(item.price) }]));
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT booking_uuid, booking_no, additional_materials FROM work_outcomes
       WHERE cardinality(additional_materials) > 0 AND add_on_items = '[]'::jsonb`);
    let priced = 0;
    const unknown = [];
    for (const row of rows) {
      const items = [];
      const seen = new Set();
      for (const name of row.additional_materials) {
        const item = byName.get(nameKey(name));
        if (!item) { unknown.push(`${row.booking_no}: ${name}`); continue; }
        if (!seen.has(item.name)) { seen.add(item.name); items.push(item); }
      }
      if (!items.length) continue;
      const total = items.reduce((sum, item) => sum + Math.round(item.price * 100), 0) / 100;
      await db.query(
        `UPDATE work_outcomes SET add_on_items = $2::jsonb, add_on_total = $3, additional_materials = $4
         WHERE booking_uuid = $1 AND add_on_items = '[]'::jsonb`,
        [row.booking_uuid, JSON.stringify(items), total, items.map((item) => item.name)]);
      priced++;
    }
    console.log(`Add-on prices: ${priced} of ${rows.length} records priced.`);
    if (unknown.length) console.log(`Not in the catalog, left unpriced: ${unknown.join('; ')}`);
  } finally { await db.end(); }
}
main().catch(reportSeedFailure);
