/**
 * Spec bms/0036: the sales rows the Admin Reports page counts, one per verified collection and one
 * (negative) per synced refund of a verified collection, on its own business date. They are the
 * rows of completion's Daily Sales list, keyed by booking UUID instead of the booking's aliases.
 */
const cents = (value) => Math.round(Number(value ?? 0) * 100);

export function salesRows(collections, refunds) {
  const byId = new Map(collections.map((row) => [row.id, row]));
  const rows = collections.map((row) => ({
    id: row.id, bookingUuid: row.bookingUuid, businessDate: row.businessDate, method: row.method, cents: cents(row.amount),
  }));
  for (const refund of refunds) {
    const original = byId.get(refund.collectionId);
    if (original) {
      rows.push({ id: refund.id, bookingUuid: original.bookingUuid, businessDate: refund.businessDate, method: original.method, cents: -cents(refund.amount) });
    }
  }
  return rows;
}

/** Replaces the sales rows in one statement. Skipped, not failed, until the analytics migration has made the table. */
export async function writeSales(client, rows) {
  const { rows: [table] } = await client.query("SELECT to_regclass('public.bms_sales') IS NOT NULL AS present");
  if (!table.present) return false;
  await client.query('DELETE FROM bms_sales');
  await insertSales(client, rows);
  return true;
}

/** Spec bms/0037: replaces the sales rows of some bookings only (a "changes" run). Skipped until the table exists. */
export async function replaceSales(client, bookingUuids, rows) {
  const { rows: [table] } = await client.query("SELECT to_regclass('public.bms_sales') IS NOT NULL AS present");
  if (!table.present) return false;
  await client.query('DELETE FROM bms_sales WHERE booking_uuid = ANY($1::uuid[])', [bookingUuids]);
  await insertSales(client, rows);
  return true;
}

async function insertSales(client, rows) {
  if (!rows.length) return;
  await client.query(
    `INSERT INTO bms_sales (id, booking_uuid, business_date, method, amount)
     SELECT * FROM unnest($1::text[], $2::uuid[], $3::text[], $4::text[], $5::numeric[])`,
    [rows.map((row) => row.id), rows.map((row) => row.bookingUuid), rows.map((row) => row.businessDate),
      rows.map((row) => row.method), rows.map((row) => (row.cents / 100).toFixed(2))],
  );
}
