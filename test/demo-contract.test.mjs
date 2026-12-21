import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  planDemo, rollPlan, truckTypeFor, helpersFor, demandFactor, isDemoBooking, paymentFor, dispatchTime, datePlus, TRUCK_TYPES, JOBS_PER_TRUCK_DAY,
  balanceDue, COLLECTION_METHOD, INSURANCE_PRICE, COD_CHARGE, MINIMUM_DEMO_BOOKINGS,
} from '../scripts/demo-common.mjs';

// The local VMMMS fleet today (6 trucks) and a slice of the truck rates catalog.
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
// The protective materials catalog (booking prisma/seeds/catalogs.sql).
const materials = [
  { name: '20x20x20 Box', price: '130.00' }, { name: 'Bubble Wrap', price: '1000.00' }, { name: 'Cling Wrap', price: '400.00' },
  { name: 'Half Bubble Wrap', price: '500.00' }, { name: 'Packaging Tape', price: '50.00' },
];
const price = new Map(materials.map((m) => [m.name, Number(m.price)]));
const anchor = '2026-11-30';
const plan = planDemo({ anchor, trucks, rates, materials, lastNumbers: { 20261118: 1 } });

test('VMMMS trucks map to the BMS truck type a customer books (C2)', () => {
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

test('one bookable truck still produces at least 300 complete, realistic bookings', () => {
  const truck = { id: 'one-truck', plate: 'NDG 5821', truckType: TRUCK_TYPES.van, garage: 'Marikina' };
  const oneTruckRates = rates.filter((rate) => rate.truckTypeId === TRUCK_TYPES.van);
  const bookings = planDemo({ anchor, trucks: [truck], rates: oneTruckRates, materials });
  assert(bookings.length >= MINIMUM_DEMO_BOOKINGS);
  for (const booking of bookings) {
    for (const field of ['client', 'fullName', 'email', 'contact', 'pickup', 'delivery', 'deliveryCity', 'itemDetails', 'instructions', 'pickupLandmark', 'deliveryLandmark', 'paymentMethod', 'totalAmount']) {
      assert.equal(typeof booking[field], 'string', `${booking.bookingNo} missing ${field}`);
      assert(booking[field].trim(), `${booking.bookingNo} has empty ${field}`);
    }
    assert(Number.isFinite(booking.amount));
    assert(Number.isFinite(booking.downpayment));
    assert.match(booking.pickup, /, [^,]+, [^,]+, (NCR|Bulacan|Cavite|Laguna|Rizal|Pampanga|Batangas), \d{4}$/);
    assert.match(booking.delivery, /, [^,]+, [^,]+, (NCR|Bulacan|Cavite|Laguna|Rizal|Pampanga|Batangas), \d{4}$/);
  }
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
  assert.deepEqual(planDemo({ anchor, trucks, rates, materials, lastNumbers: { 20261118: 1 } }).map((b) => b.id), plan.map((b) => b.id), 'same inputs, same plan');
});

test('every booking has the details the web wizard saves, at the stated shares (spec bms/0040)', () => {
  const share = (test) => plan.filter(test).length / plan.length;
  const near = (value, target, label) => assert(Math.abs(value - target) < 0.05, `${label}: ${value.toFixed(3)} vs ${target}`);
  near(share((b) => b.paymentMethod === 'GCash'), 0.35, 'GCash');
  near(share((b) => b.paymentMethod === 'COD'), 0.25, 'COD');
  near(share((b) => b.paymentMethod === 'BDO'), 0.2, 'BDO');
  near(share((b) => b.paymentMethod === 'Xendit'), 0.2, 'Xendit');
  near(share((b) => b.materials.length > 0), 0.3, 'add-ons');
  near(share((b) => b.downpayment > 0), 0.4, 'down payment');
  near(share((b) => b.insurance), 0.2, 'insurance');
  near(share((b) => b.permit), 0.15, 'permit');
  near(share((b) => b.specials.length > 0), 0.35, 'special handling');
  near(share((b) => !b.pickupLandmark.startsWith('No specific')), 0.5, 'pickup landmark');
  const counts = new Set(plan.map((b) => b.materials.length));
  for (const n of [0, 1, 2, 3, 4, 5]) assert(counts.has(n), `${n} add-ons`);
  for (const b of plan) {
    assert(Object.keys(COLLECTION_METHOD).includes(b.paymentMethod), b.paymentMethod);
    assert.equal(new Set(b.materials).size, b.materials.length);
    assert(b.materials.every((name) => price.has(name)));
    const expected = b.rate + b.materials.reduce((sum, name) => sum + price.get(name), 0) + (b.insurance ? INSURANCE_PRICE : 0) + (b.paymentMethod === 'COD' ? COD_CHARGE : 0);
    assert.equal(b.amount, Math.round(expected * 100) / 100, b.bookingNo);
    assert.equal(b.totalAmount, `₱${b.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    if (b.downpayment > 0) {
      assert.equal(b.downpayment % 10, 0);
      assert(b.downpayment >= Math.floor(b.amount * 0.3 / 10) * 10 - 10 && b.downpayment <= b.amount * 0.5, b.bookingNo);
    }
  }
  assert.throws(() => planDemo({ anchor, trucks, rates, materials: [], lastNumbers: {} }), /PROTECTIVE_MATERIALS_CATALOG_EMPTY/);
});

test('a paid booking is collected for what was left after the down payment, the way it was booked', () => {
  assert.equal(balanceDue({ amount: '3530.00', downpayment: '1200.00' }), 2330);
  assert.equal(balanceDue({ amount: '3530.00', downpayment: null }), 3530);
  assert.deepEqual(COLLECTION_METHOD, { COD: 'Cash', GCash: 'GCash', BDO: 'BDO', Xendit: 'Xendit' });
});

test('payments and times completion repeats from the booking row', () => {
  assert.equal(paymentFor({ id: 'a', paymentHold: true, version: 5 }), 'refunded');
  assert(['paid', 'partial'].includes(paymentFor({ id: 'a', paymentHold: true, version: 4 })));
  assert(['pending', 'unpaid'].includes(paymentFor({ id: 'a', paymentHold: false, version: 3 })));
  assert.equal(dispatchTime('1:00 PM'), '13:00');
  assert.equal(dispatchTime('7:00 AM'), '07:00');
});

test('customers never share an email (spec bms/0045)', () => {
  const customers = new Map();
  for (const b of plan) customers.set(b.email, (customers.get(b.email) ?? new Set()).add(`${b.client}|${b.contact}`));
  for (const [email, who] of customers) assert.equal(who.size, 1, email);
});

// Spec bms/0045: the plan moves with today.
const day = (date, options = {}) => planDemo({ anchor: date, trucks, rates, materials, lastNumbers: { 20261118: 1 }, ...options });
const move = (saved, date, locked = new Set()) => ({ anchor: date, bookings: rollPlan({
  bookings: day(date, { kept: saved.bookings.filter((b) => locked.has(b.id)) }), anchor: date, saved, taken: new Set(saved.bookings.map((b) => b.id)), locked,
}) });

test('the 12 months move with today, and most bookings keep their id (spec bms/0045)', () => {
  const saved = { anchor, bookings: plan }, next = move(saved, datePlus(anchor, 3)), before = new Map(plan.map((b) => [b.id, b]));
  const content = (b) => ({ ...b, id: undefined, createdAt: undefined });
  assert.deepEqual(next.bookings.map(content), day(next.anchor).map(content), 'the bookings are those of a fresh plan');
  assert.equal(new Set(next.bookings.map((b) => b.id)).size, next.bookings.length);
  const same = next.bookings.filter((b) => before.has(b.id));
  assert(same.length > plan.length * 0.9, `${same.length} of ${plan.length} kept their id`);
  for (const b of same) assert.deepEqual(content(b), content(before.get(b.id)), 'a kept id never changes what it stands for');
  for (const b of next.bookings) {
    assert(isDemoBooking(b));
    if (b.date < next.anchor) assert(['completed', 'cancelled'].includes(b.state), b.bookingNo);
  }
  // A trip that was ahead and is today's is written again: its job order is now Distributed.
  for (const b of next.bookings.filter((x) => x.date === next.anchor)) assert(!before.has(b.id));
  assert.deepEqual(move(next, next.anchor), next, 'moving to the same day changes nothing');
  const stored = { ...next, bookings: next.bookings.map((b) => Object.fromEntries(Object.entries(b).reverse())) };
  assert.deepEqual(move(stored, next.anchor).bookings.map((b) => b.id), next.bookings.map((b) => b.id), 'the stored key order does not matter');
});

test('a booking someone worked on keeps its place and number, and gets no twin (spec bms/0045)', () => {
  const mine = [plan.find((b) => b.date === anchor), plan.find((b) => b.date > anchor && b.state === 'assigned'), plan.find((b) => b.date > datePlus(anchor, -300))];
  const locked = new Set(mine.map((b) => b.id));
  let current = { anchor, bookings: plan };
  for (const ahead of [1, 5, 20]) {
    current = move(current, datePlus(anchor, ahead), locked);
    assert.equal(new Set(current.bookings.map((b) => b.bookingNo)).size, current.bookings.length, 'no number twice');
    for (const b of mine) {
      assert.deepEqual(current.bookings.filter((x) => x.id === b.id), [b], 'exactly as planned');
      const slot = (x) => x.date === b.date && x.truckType === b.truckType && x.garage === b.garage;
      assert.equal(current.bookings.filter(slot).length, Math.max(1, day(current.anchor).filter(slot).length), 'no extra job that day');
    }
  }
  // When the seeds write something new, everything else is written again once.
  const rewritten = rollPlan({ bookings: day(anchor, { kept: mine }), anchor, saved: { anchor, bookings: plan }, taken: new Set(plan.map((b) => b.id)), locked, rewrite: true });
  const before = new Set(plan.map((b) => b.id));
  assert.deepEqual(rewritten.filter((b) => before.has(b.id)).map((b) => b.id).sort(), [...locked].sort());
  const reserved = day(anchor, { reserved: [plan[0].bookingNo] });
  assert(!reserved.some((b) => b.bookingNo === plan[0].bookingNo));
});

test('every seed carries the identical shared helper', async () => {
  const common = await readFile(new URL('../scripts/demo-common.mjs', import.meta.url), 'utf8');
  for (const owner of ['bms-booking-service', 'bms-dispatch-service', 'bms-completion-service']) {
    assert.equal(await readFile(new URL(`../${owner}/scripts/demo-common.mjs`, import.meta.url), 'utf8'), common, owner);
  }
});
