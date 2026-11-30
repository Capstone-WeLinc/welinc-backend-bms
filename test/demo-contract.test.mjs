import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  planDemo, truckTypeFor, helpersFor, demandFactor, isDemoBooking, paymentFor, dispatchTime, datePlus, TRUCK_TYPES, JOBS_PER_TRUCK_DAY,
} from '../scripts/demo-common.mjs';

// The local VMMS fleet today (6 trucks) and a slice of the truck rates catalog.
const fleet = [
  { id: 'v-cak', plateNumber: 'CAK 9043', make: 'Mitsubishi', model: 'Fuso FE', truckSizeCategory: 'Medium Duty', capacity: 0, garage: 'Sta. Rosa' },
  { id: 'v-ndg', plateNumber: 'NDG 5821', make: 'Isuzu', model: 'Elf NKR', truckSizeCategory: 'Light Duty', capacity: 0, garage: 'Marikina' },
  { id: 'v-nre', plateNumber: 'NRE 471', make: 'Isuzu', model: 'Giga', truckSizeCategory: 'Heavy Duty', capacity: 0, garage: 'Pulilan' },
  { id: 'v-pxw', plateNumber: 'PXW 382', make: 'Toyota', model: 'Hilux', truckSizeCategory: 'Light Duty', capacity: 0, garage: 'Marikina' },
  { id: 'v-tgd', plateNumber: 'TGD 908', make: 'Foton', model: 'Tornado', truckSizeCategory: 'Heavy Duty', capacity: 0, garage: 'Sta. Rosa' },
  { id: 'v-wob', plateNumber: 'WOB 2947', make: 'Hino', model: '300 Series', truckSizeCategory: 'Light Duty', capacity: 0, garage: 'Marikina' },
];
const trucks = fleet.map((v) => ({ id: v.id, plate: v.plateNumber, truckType: truckTypeFor(v), garage: v.garage })).filter((t) => t.truckType);
const rates = [];
for (const code of ['NC', 'N1', 'N2', 'S1', 'S2', 'L1', 'L2', 'R1', 'R2']) {
  rates.push({ id: `${code}-6w`, truckTypeId: TRUCK_TYPES.sixWheeler, locationCode: code, name: `${code}: 6W 14FT. Truck w/ Lifter (2 Helpers)`, rate: 8490 });
  rates.push({ id: `${code}-10`, truckTypeId: TRUCK_TYPES.closedVan, locationCode: code, name: `${code}: 10FT. Closed Van (2 Helpers)`, rate: 7990 });
  rates.push({ id: `${code}-4w`, truckTypeId: TRUCK_TYPES.van, locationCode: code, name: `${code}: 4W L300 FB Van`, rate: 4990 });
  rates.push({ id: `${code}-4w2`, truckTypeId: TRUCK_TYPES.van, locationCode: code, name: `${code}: 4W L300 FB Van (2 HELPERS)`, rate: 6480 });
}
for (const code of ['NN', 'SS']) rates.push({ id: `${code}-6w`, truckTypeId: TRUCK_TYPES.sixWheeler, locationCode: code, name: `${code}: 6W 14FT. Truck w/ lifter`, rate: 5990 });
const anchor = '2026-11-30';
const plan = planDemo({ anchor, trucks, rates, lastNumbers: { 20261118: 1 } });

test('VMMS trucks map to the BMS truck type a customer books (C2)', () => {
  assert.deepEqual(fleet.map(truckTypeFor), [TRUCK_TYPES.sixWheeler, TRUCK_TYPES.closedVan, null, TRUCK_TYPES.van, null, TRUCK_TYPES.closedVan]);
  assert.equal(truckTypeFor({ truckSizeCategory: 'Light Duty', capacity: 1000 }), TRUCK_TYPES.van);
  assert.equal(truckTypeFor({ truckSizeCategory: 'Light Duty', capacity: 3500 }), TRUCK_TYPES.closedVan);
  assert.equal(truckTypeFor({ truckSizeCategory: '10ft. Closed Van' }), TRUCK_TYPES.closedVan);
  assert.equal(helpersFor('N1: 4W L300 FB Van', TRUCK_TYPES.van), 1);
  assert.equal(helpersFor('NN: 14FT. Truck w/ Lifter (1 HELPER)', TRUCK_TYPES.sixWheeler), 1);
  assert.equal(helpersFor('SS: 6W 14FT. Truck w/ lifter', TRUCK_TYPES.sixWheeler), 2);
  assert.equal(helpersFor('N1: 10FT. Closed Van (2 Helpers)', TRUCK_TYPES.closedVan), 2);
});

test('a year of history plus two weeks ahead, never more jobs a day than trucks of a type (C2, C3)', () => {
  assert.equal(plan[0].date >= datePlus(anchor, -365), true);
  assert.equal(plan.at(-1).date <= datePlus(anchor, 14), true);
  const perDay = new Map();
  for (const b of plan) {
    const key = `${b.date}|${b.truckType}|${b.garage}`;
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
    assert(rates.some((rate) => rate.id === b.rateId && rate.truckTypeId === b.truckType && rate.locationCode === b.code));
  }
  for (const [key, count] of perDay) {
    const [, type, garage] = key.split('|');
    assert(count <= trucks.filter((t) => t.truckType === type && t.garage === garage).length, key);
  }
  const past = plan.filter((b) => b.date < anchor);
  const perTruckDay = past.length / (trucks.length * 365);
  assert(perTruckDay > JOBS_PER_TRUCK_DAY * 0.7 && perTruckDay < JOBS_PER_TRUCK_DAY * 1.1, `jobs per truck per day ${perTruckDay}`);
});

test('busy and quiet seasons show in the volume (C3)', () => {
  assert(demandFactor('2026-11-29') < demandFactor('2026-11-30')); // Sunday vs Monday
  assert(demandFactor('2026-07-13') < demandFactor('2026-04-13')); // rains vs summer
  assert(demandFactor('2025-12-15') > demandFactor('2026-02-16')); // before Christmas
  const count = (from, to) => plan.filter((b) => b.date >= from && b.date <= to).length;
  assert(count('2025-12-01', '2025-12-21') > count('2026-07-06', '2026-07-26'));
  const sundays = plan.filter((b) => new Date(`${b.date}T00:00:00Z`).getUTCDay() === 0 && b.date < anchor).length;
  const mondays = plan.filter((b) => new Date(`${b.date}T00:00:00Z`).getUTCDay() === 1 && b.date < anchor).length;
  assert(sundays * 2 < mondays);
});

test('states follow the calendar: history done, today on the road, the next days still being planned', () => {
  for (const b of plan) {
    if (b.date < anchor) assert(['completed', 'cancelled'].includes(b.state));
    else if (b.date === anchor) assert.equal(b.state, 'assigned');
    else assert(['assigned', 'unassigned', 'cancelled'].includes(b.state));
    assert(b.createdAt < `${anchor}T00:00:00+08:00` || Date.parse(b.createdAt) < Date.parse(`${anchor}T00:00:00+08:00`));
    assert(b.createdDate <= b.date);
  }
  const past = plan.filter((b) => b.date < anchor);
  const cancelled = past.filter((b) => b.state === 'cancelled').length / past.length;
  assert(cancelled > 0.02 && cancelled < 0.12);
  assert(plan.some((b) => b.date > anchor && b.state === 'unassigned'));
});

test('real looking customers and Philippine addresses (C5)', () => {
  for (const b of plan.slice(0, 200)) {
    assert.doesNotMatch(b.client, /demo|test/i);
    assert.match(b.email, /@example\.com$/);
    assert.match(b.contact, /^\+639\d{9}$/);
    assert.match(b.pickup, /, (NCR|Bulacan|Cavite|Laguna|Rizal|Pampanga|Batangas), \d{4}$/);
  }
});

test('booking numbers continue after real ones and ids mark demo bookings', () => {
  assert.equal(new Set(plan.map((b) => b.bookingNo)).size, plan.length);
  assert.equal(new Set(plan.map((b) => b.id)).size, plan.length);
  const onRealDay = plan.filter((b) => b.bookingNo.startsWith('BN-20261118-'));
  if (onRealDay.length) assert(onRealDay.every((b) => Number(b.bookingNo.slice(-5)) > 1));
  for (const b of plan.slice(0, 50)) assert(isDemoBooking({ id: b.id, bookingNo: b.bookingNo, createdAt: b.createdAt }));
  assert(!isDemoBooking({ id: plan[0].id, bookingNo: plan[1].bookingNo, createdAt: plan[0].createdAt }));
  assert.deepEqual(planDemo({ anchor, trucks, rates, lastNumbers: { 20261118: 1 } }).map((b) => b.id), plan.map((b) => b.id), 'same inputs, same plan');
});

test('payments and times completion repeats from the booking row', () => {
  assert.equal(paymentFor({ id: 'a', paymentHold: true, version: 5 }), 'refunded');
  assert(['paid', 'partial'].includes(paymentFor({ id: 'a', paymentHold: true, version: 4 })));
  assert(['pending', 'unpaid'].includes(paymentFor({ id: 'a', paymentHold: false, version: 3 })));
  assert.equal(dispatchTime('1:00 PM'), '13:00');
  assert.equal(dispatchTime('7:00 AM'), '07:00');
});

test('every seed carries the identical shared helper', async () => {
  const common = await readFile(new URL('../scripts/demo-common.mjs', import.meta.url), 'utf8');
  for (const owner of ['bms-booking-service', 'bms-dispatch-service', 'bms-completion-service']) {
    assert.equal(await readFile(new URL(`../${owner}/scripts/demo-common.mjs`, import.meta.url), 'utf8'), common, owner);
  }
});
