// covers: spec bms/0037 (the projection reads only what changed, with a full run as a safety net)
import test from 'node:test';
import assert from 'node:assert/strict';
import { changesSync, fullSync } from '../sync.mjs';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const booking = (n) => ({ id: uuid(n), bookingId: `WL-${n}`, bookingNo: `BN-${n}`, client: 'C', service: 'S', date: '2026-12-01', status: 'Assigned', amount: '1000', createdAt: 't', updatedAt: 't' });

/** A pool whose one client records every statement. */
function fakePool() {
  const statements = [];
  const client = {
    query: async (sql, values) => {
      statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), values });
      if (sql.includes('to_regclass')) return { rows: [{ present: true }] };
      return { rows: [] };
    },
    release: () => {},
  };
  return { pool: { connect: async () => client }, statements };
}

/** A source that answers from a table of paths and records each call. */
function fakeSource(answers) {
  const calls = [];
  const source = async (service, path, body) => {
    calls.push({ service, path: path.split('?')[0], since: new URLSearchParams(path.split('?')[1] ?? '').get('since'), body });
    const answer = answers[path.split('?')[0]];
    return typeof answer === 'function' ? answer(body) : answer;
  };
  return { source, calls };
}

test('a "changes" run with nothing changed reads three tiny answers and writes nothing', async () => {
  const { source, calls } = fakeSource({ '/internal/booking': [], '/internal/dispatch/assignments': [], '/internal/completion/read-model/changes': { bookingUuids: [] } });
  const { pool, statements } = fakePool();
  const since = new Date('2026-12-01T00:00:00Z');
  assert.deepEqual(await changesSync(source, pool, since), { mode: 'changes', bookings: 0 });
  assert.deepEqual(calls.map((call) => call.since), Array(3).fill(since.toISOString()));
  assert.equal(statements.length, 0, 'no transaction at all');
});

test('a "changes" run rewrites exactly the bookings changed in any service, from all three', async () => {
  const { source, calls } = fakeSource({
    '/internal/booking': [booking(1)],
    '/internal/dispatch/assignments': [{ bookingUuid: uuid(2), state: 'RELEASING' }],
    '/internal/completion/read-model/changes': { bookingUuids: [uuid(3), uuid(1)] },
    '/internal/booking/by-ids': (body) => body.ids.filter((id) => id !== uuid(3)).map((id) => booking(Number(id.slice(-12)))),
    '/internal/dispatch/assignments/by-bookings': () => [{ id: 'a1', bookingUuid: uuid(1), state: 'CONFIRMED', helperIds: [] }],
    '/internal/completion/read-model/by-bookings': () => ({
      work: [], collections: [{ id: 'c2', bookingUuid: uuid(2), businessDate: '2026-12-01', method: 'Cash', amount: '500' }], refunds: [],
    }),
  });
  const { pool, statements } = fakePool();
  const result = await changesSync(source, pool, new Date());
  // 1 changed in booking, 2 in dispatch, 3 in completion; 3 no longer exists in booking, so it isn't projected
  assert.deepEqual(result, { mode: 'changes', bookings: 2, sales: 1 });
  assert.deepEqual(calls.find((call) => call.path === '/internal/booking/by-ids').body.ids, [uuid(2), uuid(3)], 'only the bookings not already read');
  const upserted = statements.filter((s) => s.sql.startsWith('INSERT INTO bookings')).map((s) => s.values[0]);
  assert.deepEqual(upserted.sort(), [uuid(1), uuid(2)]);
  assert.ok(statements.some((s) => s.sql.startsWith('INSERT INTO scheduled_bookings') && s.values[1] === uuid(1)));
  assert.ok(statements.some((s) => s.sql.startsWith('DELETE FROM scheduled_bookings') && s.values[0] === uuid(2)), 'an assignment no longer confirmed is removed');
  const salesDelete = statements.find((s) => s.sql.startsWith('DELETE FROM bms_sales'));
  assert.deepEqual(salesDelete.values[0].sort(), [uuid(1), uuid(2)], 'only these bookings\' sales rows are replaced');
  assert.ok(!statements.some((s) => s.sql.includes('NOT (booking_uuid = ANY')), 'a changes run never removes other bookings');
  assert.deepEqual([statements[0].sql, statements.at(-1).sql], ['BEGIN', 'COMMIT']);
});

test('the per-booking lookups go 500 bookings at a time', async () => {
  const many = Array.from({ length: 1201 }, (_, i) => booking(i + 1));
  const { source, calls } = fakeSource({
    '/internal/booking': many, '/internal/dispatch/assignments': [], '/internal/completion/read-model/changes': { bookingUuids: [] },
    '/internal/dispatch/assignments/by-bookings': () => [], '/internal/completion/read-model/by-bookings': () => ({ work: [], collections: [], refunds: [] }),
  });
  await changesSync(source, fakePool().pool, new Date());
  assert.deepEqual(calls.filter((call) => call.path === '/internal/dispatch/assignments/by-bookings').map((call) => call.body.bookingUuids.length), [500, 500, 201]);
  assert.equal(calls.filter((call) => call.path === '/internal/booking/by-ids').length, 0, 'every booking was already read');
});

test('a full run reads everything, removes bookings that are gone and replaces all sales rows', async () => {
  const { source } = fakeSource({
    '/internal/booking': [booking(1)], '/internal/dispatch/assignments': [],
    '/internal/completion/read-model': { work: [], collections: [], refunds: [] },
  });
  const { pool, statements } = fakePool();
  assert.deepEqual(await fullSync(source, pool), { mode: 'full', bookings: 1, assignments: 0, sales: 0 });
  assert.ok(statements.some((s) => s.sql.startsWith('DELETE FROM bms_projection_rows WHERE NOT')));
  assert.ok(statements.some((s) => s.sql === 'DELETE FROM bms_sales'));
});

test('a failed run rolls back', async () => {
  const { source } = fakeSource({ '/internal/booking': [booking(1)], '/internal/dispatch/assignments': [], '/internal/completion/read-model': { work: [], collections: [], refunds: [] } });
  const statements = [];
  const pool = { connect: async () => ({
    query: async (sql) => { statements.push(sql.trim().split(/\s/)[0]); if (sql.includes('INSERT INTO bookings')) throw new Error('boom'); return { rows: [] }; },
    release: () => {},
  }) };
  await assert.rejects(fullSync(source, pool), /boom/);
  assert.deepEqual(statements, ['BEGIN', 'INSERT', 'ROLLBACK']);
});
