// covers: spec bms/0036 (the Daily Sales rows the projection keeps for the Admin Reports page)
import test from 'node:test';
import assert from 'node:assert/strict';
import { salesRows, writeSales } from '../sales.mjs';

const collections = [
  { id: 'c1', bookingUuid: 'b1', businessDate: '2026-11-02', method: 'Cash', amount: '1500.50' },
  { id: 'c2', bookingUuid: 'b2', businessDate: '2026-11-03', method: 'GCash', amount: 2000 },
];

test('one row per verified collection and a negative row per refund, on the refund\'s own date', () => {
  const rows = salesRows(collections, [
    { id: 'r1', collectionId: 'c1', businessDate: '2026-12-01', amount: '500.25' },
    { id: 'r2', collectionId: 'not-verified', businessDate: '2026-12-01', amount: 100 },
  ]);
  assert.deepEqual(rows, [
    { id: 'c1', bookingUuid: 'b1', businessDate: '2026-11-02', method: 'Cash', cents: 150050 },
    { id: 'c2', bookingUuid: 'b2', businessDate: '2026-11-03', method: 'GCash', cents: 200000 },
    // A refund keeps its collection's booking and method; a refund of an unverified collection is left out
    { id: 'r1', bookingUuid: 'b1', businessDate: '2026-12-01', method: 'Cash', cents: -50025 },
  ]);
});

test('rows are replaced in one insert, and skipped until the table exists', async () => {
  const queries = [];
  const client = (present) => ({
    query: async (sql, values) => { queries.push({ sql, values }); return { rows: [{ present }] }; },
  });
  assert.equal(await writeSales(client(false), salesRows(collections, [])), false);
  assert.equal(queries.length, 1);
  queries.length = 0;
  assert.equal(await writeSales(client(true), salesRows(collections, [])), true);
  assert.equal(queries.length, 3);
  assert.match(queries[1].sql, /DELETE FROM bms_sales/);
  assert.deepEqual(queries[2].values[4], ['1500.50', '2000.00']);
});
