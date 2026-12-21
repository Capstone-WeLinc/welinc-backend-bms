// Shared by the booking, dispatch and completion demo seeds (spec bms/0030). Every service keeps an
// identical copy of this file; test/demo-contract.test.mjs checks that they match.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

export const DATASET = 'bms-demo-v3';
export const MANILA = 'Asia/Manila';
/** Raise it when the seeds write something new: the next plan then rewrites every demo booking nobody touched (spec bms/0045). */
export const PLAN_FORMAT = 4;
/** Seeded rows that belong to no booking are filed under this id (spec bms/0078). */
export const NO_BOOKING = '00000000-0000-0000-0000-000000000000';

export function seedError(code) { const error = new Error(code); error.seedCode = code; return error; }

/** A stable UUID for a demo record, from its kind and a key (for a booking, its booking number). */
export function seedId(kind, key) {
  const h = createHash('sha256').update(`${DATASET}:${kind}:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
/**
 * A demo booking's id comes from its booking number and the time it was made, so any service can
 * tell a demo booking from a real one by its row alone, and a new plan never reuses an old id.
 */
export const demoBookingId = (bookingNo, createdAt) => seedId('booking', `${bookingNo}|${new Date(createdAt).toISOString()}`);
export const isDemoBooking = (booking) => Boolean(booking?.bookingNo && booking.createdAt) && booking.id === demoBookingId(booking.bookingNo, booking.createdAt);

/** The seed's today: Manila's, or the date a seed job pins so all three services agree (spec bms/0045). */
export const manilaToday = () => process.env.BMS_SEED_ANCHOR_DATE || new Date().toLocaleDateString('en-CA', { timeZone: MANILA });
export function datePlus(day, offset) { return new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10); }
export function daysBetween(from, to) { return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000); }
/** A Manila wall-clock time on a date, as an ISO timestamp. */
export function manilaTime(day, hour, minute = 0) {
  return new Date(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`).toISOString();
}

/** A repeatable random stream for a key (mulberry32 seeded from SHA-256). */
export function random(key) {
  let a = createHash('sha256').update(`${DATASET}:${key}`).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = (r, list) => list[Math.floor(r() * list.length)];
export function weighted(r, entries) {
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = r() * total;
  for (const [value, weight] of entries) { roll -= weight; if (roll < 0) return value; }
  return entries.at(-1)[0];
}
/** A number in [0, 1) from a key alone, for choices another service must repeat. */
export const unit = (key) => random(key)();

// ---- Trucks (demo-data.md section A and ask C2) ----

export const TRUCK_TYPES = { van: '4W L300 FB Van', closedVan: '10ft. Closed Van', sixWheeler: '6W 14ft. with Lifter' };
const VAN_MODELS = /L300|Hilux|Hiace|H100|Starex|Urvan|Carry|Traviz/i;

/** The BMS truck type a VMMMS truck can be booked as, or null when BMS has no rate for it. */
export function truckTypeFor(vehicle) {
  const category = String(vehicle?.truckSizeCategory ?? '');
  if (Object.values(TRUCK_TYPES).includes(category)) return category;
  if (/light/i.test(category)) {
    const capacity = Number(vehicle.capacity) || 0;
    if (capacity > 0) return capacity <= 1500 ? TRUCK_TYPES.van : TRUCK_TYPES.closedVan;
    return VAN_MODELS.test(`${vehicle.make ?? ''} ${vehicle.model ?? ''}`) ? TRUCK_TYPES.van : TRUCK_TYPES.closedVan;
  }
  if (/medium/i.test(category)) return TRUCK_TYPES.sixWheeler;
  return null; // Heavy Duty: no BMS truck rate yet (demo-data.md ask C8), so never booked
}
/** Helpers on a job: what the booked rate says ("2 Helpers"), else 1 on a van and 2 on a 6 wheeler. */
export function helpersFor(rateName, truckType) {
  const stated = /(\d)\s*helpers?\b/i.exec(rateName ?? '');
  if (stated) return Number(stated[1]);
  return truckType === TRUCK_TYPES.sixWheeler ? 2 : 1;
}

// ---- Places (demo-data.md ask C5) ----

const AREAS = {
  NCR: [
    ['Marikina', 'NCR', '1800', ['Concepcion Uno', 'Sto. Niño', 'Parang', 'Malanday', 'Nangka', 'Kalumpang']],
    ['Pasig', 'NCR', '1600', ['Kapitolyo', 'Ugong', 'Rosario', 'Pinagbuhatan', 'Manggahan', 'San Antonio']],
    ['Quezon City', 'NCR', '1100', ['Commonwealth', 'Batasan Hills', 'Cubao', 'Project 4', 'Teachers Village East', 'Fairview']],
    ['Mandaluyong', 'NCR', '1550', ['Highway Hills', 'Plainview', 'Wack-Wack Greenhills']],
    ['Taguig', 'NCR', '1630', ['Fort Bonifacio', 'Ususan', 'Western Bicutan']],
  ],
  Bulacan: [
    ['Malolos', 'Bulacan', '3000', ['Sumapang Matanda', 'Longos', 'Tikay', 'Bulihan', 'Mojon']],
    ['Pulilan', 'Bulacan', '3005', ['Poblacion', 'Longos', 'Tibag', 'Dampol 1st', 'Cutcut']],
    ['Meycauayan', 'Bulacan', '3020', ['Malhacan', 'Pandayan', 'Saluysoy']],
    ['Baliwag', 'Bulacan', '3006', ['Sabang', 'Tangos', 'Pinagbarilan']],
  ],
  Cavite: [
    ['Imus', 'Cavite', '4103', ['Anabu I-A', 'Bucandala', 'Medicion']],
    ['Bacoor', 'Cavite', '4102', ['Molino III', 'Talaba', 'Niog']],
    ['Dasmariñas', 'Cavite', '4114', ['Salitran', 'Paliparan', 'Burol']],
  ],
  Laguna: [
    ['Sta. Rosa', 'Laguna', '4026', ['Balibago', 'Dila', 'Tagapo', 'Pooc', 'Malusak']],
    ['Biñan', 'Laguna', '4024', ['San Antonio', 'Canlalay', 'Sto. Tomas', 'Platero']],
    ['Calamba', 'Laguna', '4027', ['Real', 'Parian', 'Halang', 'Canlubang']],
    ['San Pedro', 'Laguna', '4023', ['Landayan', 'Pacita', 'San Vicente']],
  ],
  Rizal: [
    ['Cainta', 'Rizal', '1900', ['San Isidro', 'San Andres', 'Sto. Domingo']],
    ['Antipolo', 'Rizal', '1870', ['Dela Paz', 'Mayamot', 'San Roque']],
    ['Taytay', 'Rizal', '1920', ['San Juan', 'Dolores', 'Muzon']],
  ],
  Pampanga: [
    ['San Fernando', 'Pampanga', '2000', ['Dolores', 'Sindalan', 'Telabastagan']],
    ['Angeles', 'Pampanga', '2009', ['Balibago', 'Pampang', 'Cutcut']],
  ],
  Batangas: [
    ['Lipa', 'Batangas', '4217', ['Marawoy', 'Sabang', 'Tambo']],
    ['Sto. Tomas', 'Batangas', '4234', ['San Antonio', 'San Rafael']],
    ['Batangas City', 'Batangas', '4200', ['Kumintang Ibaba', 'Alangilan', 'Pallocan West']],
  ],
};
/** Pickup and delivery area of each truck rate location code (welinc-web-bms location-data.ts). */
export const ROUTES = {
  NC: ['NCR', 'NCR'], N1: ['NCR', 'Bulacan'], N2: ['NCR', 'Bulacan'], S1: ['NCR', 'Cavite'], S2: ['NCR', 'Cavite'],
  L1: ['NCR', 'Laguna'], L2: ['NCR', 'Laguna'], R1: ['NCR', 'Rizal'], R2: ['NCR', 'Rizal'], NN: ['Pampanga', 'Bulacan'], SS: ['Cavite', 'Batangas'],
};
/** The routes a garage mostly serves; a repeated code is served more often. */
export function garageRoutes(garage) {
  if (/marikina/i.test(garage)) return ['NC', 'NC', 'NC', 'NC', 'R1', 'R2', 'N1'];
  if (/rosa|laguna/i.test(garage)) return ['NC', 'L1', 'L1', 'L2', 'S1', 'S2', 'SS'];
  if (/pulilan|bulacan/i.test(garage)) return ['N1', 'N1', 'N2', 'NN', 'NC'];
  return ['NC', 'NC', 'N1', 'S1', 'L1', 'R1'];
}
const STREETS = ['Mahogany St.', 'Sampaguita St.', 'Rizal Ave.', 'Mabini St.', 'Narra St.', 'Acacia St.', 'Bonifacio St.', 'Molave St.', 'Ilang-Ilang St.', 'Gen. Luna St.', 'Kalayaan Ave.', 'Maginhawa St.'];
function address(r, area, { condo = false, business = false } = {}) {
  const [city, province, zip, barangays] = pick(r, AREAS[area]);
  const street = pick(r, STREETS);
  const place = condo ? `Unit ${1 + Math.floor(r() * 30)}${pick(r, ['A', 'B', 'C', 'F'])}, Tower ${1 + Math.floor(r() * 3)}, ${street}`
    : business ? `${10 + Math.floor(r() * 990)} ${street}` : `Blk ${1 + Math.floor(r() * 40)} Lot ${1 + Math.floor(r() * 30)} ${street}`;
  return { text: `${place}, ${pick(r, barangays)}, ${city}, ${province}, ${zip}`, city };
}

// ---- Customers (ask C5) ----

const FIRST = ['Maria', 'Jose', 'Ana', 'Juan', 'Kristine', 'Mark', 'Angelica', 'John Paul', 'Rhea', 'Carlo', 'Jasmine', 'Paolo', 'Liza', 'Miguel', 'Camille', 'Rafael', 'Patricia', 'Joshua', 'Bea', 'Gabriel', 'Nicole', 'Ramil', 'Grace', 'Dennis', 'Joy', 'Arnel', 'Cherry', 'Noel', 'Mylene', 'Ronaldo'];
const LAST = ['Santos', 'Reyes', 'Cruz', 'Bautista', 'Ocampo', 'Garcia', 'Mendoza', 'Torres', 'Tomas', 'Andrada', 'Castillo', 'Flores', 'Villanueva', 'Ramos', 'Rivera', 'Aquino', 'Navarro', 'Salazar', 'Mercado', 'Domingo', 'Gutierrez', 'Pascual', 'Soriano', 'Valdez', 'Lim', 'Tan', 'Go', 'Sy', 'Dela Rosa', 'De Guzman'];
const BUSINESS_NAMES = ['Marikina', 'Rizal', 'Golden', 'Sto. Niño', 'Pasig', 'St. Joseph', 'Bagong Silang', 'Southview', 'Northgate', 'Laguna', 'Bulacan', 'Kalayaan', 'Mabuhay', 'Sampaguita', 'Pacific'];
const BUSINESS_KINDS = ['Hardware Supply', 'Furniture Trading', 'Bakeshop', 'Printing Services', 'Trading', 'Merchandising', 'Enterprises', 'Office Solutions', 'Appliance Center', 'Pharmacy', 'Electrical Supply', 'Water Refilling Station', 'Dental Clinic', 'Learning Center', 'Food Products'];
/**
 * Customers drawn with a name an earlier one has get their own email (spec bms/0045): two clients
 * never share one. The first keeps the plain address.
 */
function ownEmails(list) {
  const used = new Set();
  for (const customer of list) {
    const [name, domain] = customer.email.split('@');
    for (let n = 2; used.has(customer.email); n++) customer.email = `${name}.${n}@${domain}`;
    used.add(customer.email);
  }
  return list;
}
const slug = (text) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '');
function person(index) {
  const r = random(`person:${index}`);
  const first = pick(r, FIRST), last = pick(r, LAST), name = `${first} ${last}`;
  // example.com never delivers mail, so a demo booking can't email a real person.
  return { client: name, fullName: name, email: `${slug(first)}.${slug(last)}${index % 7 ? '' : index}@example.com`, contact: `+639${String(150000000 + Math.floor(r() * 849999999)).slice(0, 9)}` };
}
function business(index) {
  const r = random(`business:${index}`);
  const name = `${pick(r, BUSINESS_NAMES)} ${pick(r, BUSINESS_KINDS)}`, contactPerson = `${pick(r, FIRST)} ${pick(r, LAST)}`;
  return { client: name, fullName: contactPerson, email: `${slug(name)}@example.com`, contact: `+639${String(150000000 + Math.floor(r() * 849999999)).slice(0, 9)}`, business: true };
}

// ---- Volume (asks C3) ----

export const JOBS_PER_TRUCK_DAY = 1;
export const MINIMUM_DEMO_BOOKINGS = 300;
/** How busy a day is: quiet Sundays and rains, busy summer and the weeks before Christmas. */
export function demandFactor(day) {
  const d = new Date(`${day}T00:00:00Z`), dow = d.getUTCDay(), month = d.getUTCMonth() + 1, date = d.getUTCDate();
  let factor = [0.35, 1, 1, 1, 1, 1, 1.15][dow];
  if (month >= 6 && month <= 9) factor *= 0.8;
  if (month >= 3 && month <= 5) factor *= 1.05;
  if (month === 12 && date <= 23) factor *= 1.3;
  if ((month === 12 && [24, 25, 31].includes(date)) || (month === 1 && date === 1)) factor *= 0.15;
  if (month === 1 && date >= 2 && date <= 10) factor *= 0.75;
  return factor;
}
export const HISTORY_DAYS = 365;
export const FUTURE_DAYS = 14;
const SERVICES = {
  [TRUCK_TYPES.van]: [['Corporate Delivery', 40], ['Lipat Bahay', 30], ['Unit to Unit Transfer', 20], ['Office Pull Out', 10]],
  [TRUCK_TYPES.closedVan]: [['Lipat Bahay', 50], ['Office Pull Out', 20], ['Corporate Delivery', 20], ['Unit to Unit Transfer', 10]],
  [TRUCK_TYPES.sixWheeler]: [['Lipat Bahay', 45], ['Office Pull Out', 35], ['Corporate Delivery', 20]],
};
const TIMES = [['7:00 AM', 2], ['8:00 AM', 4], ['9:00 AM', 3], ['10:00 AM', 2], ['1:00 PM', 1]];
export function dispatchTime(preferred) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(preferred ?? '').trim());
  if (!m) return '08:00';
  const hour = (Number(m[1]) % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}:${m[2]}`;
}
const ITEMS = {
  'Lipat Bahay': ['Ref, washing machine, 2 beds, sala set and about 20 boxes', 'Queen bed, cabinet, dining set and 15 boxes', 'Studio unit: bed, TV, small ref and 10 boxes', 'Sofa, 2 cabinets, aircon unit and 25 boxes'],
  'Office Pull Out': ['12 office tables, 20 chairs and 3 filing cabinets', 'Workstations, conference table and 30 boxes of files', 'Server rack, 8 desktops and 15 boxes'],
  'Corporate Delivery': ['40 cartons of stock for the branch', 'Display shelves and 25 boxes of merchandise', '20 sacks of rice and 30 cases of water', 'Construction materials: tiles and 60 bags of cement'],
  'Unit to Unit Transfer': ['1BR unit contents: bed, sofa, 12 boxes', 'Studio contents and a small ref', 'Cabinet, mattress and 8 boxes'],
};
const INSTRUCTIONS = ['No special handling instructions.', 'No special handling instructions.', 'No special handling instructions.', '3rd floor, no elevator.', 'Gate pass needed from the admin office.', 'Fragile: glass display cabinet.', 'Call upon arrival.', 'Loading dock opens at 8 AM.', 'Narrow street; the truck parks at the corner.'];

// ---- Booking details the web wizard always saves (spec bms/0040) ----

/** The wizard's payment options (spec bms/0040): cards go through Xendit, so they are not a method of their own. */
export const PAYMENT_METHODS = [['GCash', 35], ['COD', 25], ['BDO', 20], ['Xendit', 20]];
/** The Daily Sales method a booked payment method is collected as. */
export const COLLECTION_METHOD = { COD: 'Cash', GCash: 'GCash', BDO: 'BDO', Xendit: 'Xendit' };
/** Prices the web wizard adds to the truck rate (welinc-web-bms CostSummary.tsx). */
export const INSURANCE_PRICE = 1500;
export const COD_CHARGE = 300;
export const SHARES = { addOns: 0.3, downpayment: 0.4, insurance: 0.2, permit: 0.15, specials: 0.35, landmark: 0.5 };
const SPECIALS = ['Fragile Items', 'Heavy Items', 'Appliance Handling'];
const LANDMARKS = ['Near the barangay hall', 'Beside the 7-Eleven', 'Across the chapel', 'Near the elementary school', 'Behind the public market', 'In front of the basketball court', 'Near the gasoline station', 'Corner of the main road'];
const money = (value) => Math.round(value * 100) / 100;
export const pesos = (value) => `₱${money(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Up to n different items of a list, in the list's order. */
function some(r, list, n) {
  const chosen = new Set();
  while (chosen.size < Math.min(n, list.length)) chosen.add(Math.floor(r() * list.length));
  return [...chosen].sort((a, b) => a - b).map((i) => list[i]);
}
/**
 * The payment method, add-ons, extras, down payment and amount of one booking, the way the web
 * wizard adds them up. Seeded from the booking number, so the rest of the plan stays as it was.
 */
export function bookingDetails(bookingNo, rate, materials) {
  const r = random(`details:${bookingNo}`);
  const paymentMethod = weighted(r, PAYMENT_METHODS);
  const addOns = r() < SHARES.addOns ? some(r, materials, 1 + Math.floor(r() * 5)) : [];
  const insurance = r() < SHARES.insurance, permit = r() < SHARES.permit;
  const specials = r() < SHARES.specials ? some(r, SPECIALS, 1 + Math.floor(r() * 2)) : [];
  const pickupLandmark = r() < SHARES.landmark ? pick(r, LANDMARKS) : 'No specific pickup landmark.';
  const deliveryLandmark = r() < SHARES.landmark ? pick(r, LANDMARKS) : 'No specific delivery landmark.';
  const amount = money(rate + addOns.reduce((sum, item) => sum + item.price, 0) + (insurance ? INSURANCE_PRICE : 0) + (paymentMethod === 'COD' ? COD_CHARGE : 0));
  const hasDownpayment = r() < SHARES.downpayment;
  const downpayment = hasDownpayment ? Math.floor((amount * (0.3 + 0.2 * r())) / 10) * 10 : 0;
  return {
    paymentMethod, materials: addOns.map((item) => item.name), insurance, permit, specials,
    pickupLandmark, deliveryLandmark, amount, totalAmount: pesos(amount), downpayment,
  };
}

/**
 * The whole demo for a fleet, as booking stores it: one plan, written once and then only read back.
 * trucks: [{ id, plate, truckType, garage }] (bookable only); rates: active truck_rates rows;
 * materials: protective materials catalog rows [{ name, price }];
 * lastNumbers: { 'YYYYMMDD': highest real booking number suffix that day };
 * kept: earlier planned bookings to leave as they are, each in the place of the job planned for its
 * truck and day; reserved: booking numbers not to use (spec bms/0045).
 */
export function planDemo({ anchor, trucks, rates, materials, lastNumbers = {}, kept = [], reserved = [] }) {
  if (!materials?.length) throw seedError('PROTECTIVE_MATERIALS_CATALOG_EMPTY');
  const catalog = [...materials].map((m) => ({ name: m.name, price: Number(m.price) })).sort((a, b) => a.name.localeCompare(b.name));
  const buckets = new Map();
  for (const truck of trucks) {
    const key = `${truck.truckType}|${truck.garage}`;
    buckets.set(key, { truckType: truck.truckType, garage: truck.garage, count: (buckets.get(key)?.count ?? 0) + 1 });
  }
  const bucketList = [...buckets.values()].sort((a, b) => `${a.truckType}|${a.garage}`.localeCompare(`${b.truckType}|${b.garage}`));
  const people = ownEmails(Array.from({ length: 260 }, (_, i) => person(i))), businesses = ownEmails(Array.from({ length: 70 }, (_, i) => business(i)));
  const planned = [];
  const days = [];
  for (let offset = -HISTORY_DAYS; offset <= FUTURE_DAYS; offset++) {
    const day = datePlus(anchor, offset), r = random(`day:${day}`);
    const booked = offset > 0 ? Math.max(0.1, 1 - offset / (FUTURE_DAYS + 2)) : 1;
    const slots = [];
    for (const bucket of bucketList) {
      const want = bucket.count * JOBS_PER_TRUCK_DAY * demandFactor(day) * booked * (0.85 + 0.3 * r());
      const count = Math.min(bucket.count, Math.floor(want) + (r() < want % 1 ? 1 : 0));
      const routes = garageRoutes(bucket.garage).filter((code) => rates.some((rate) => rate.truckTypeId === bucket.truckType && rate.locationCode === code));
      slots.push({ bucket, count: routes.length ? count : 0, routes });
    }
    days.push({ day, offset, r, slots });
  }
  let remaining = MINIMUM_DEMO_BOOKINGS - days.reduce((total, entry) => total + entry.slots.reduce((sum, slot) => sum + slot.count, 0), 0);
  if (remaining > 0) {
    const busyDaysFirst = [...days].sort((a, b) => demandFactor(b.day) - demandFactor(a.day) || a.day.localeCompare(b.day));
    for (const entry of busyDaysFirst) {
      for (const slot of entry.slots) {
        if (!slot.routes.length) continue;
        const added = Math.min(remaining, slot.bucket.count - slot.count);
        slot.count += added;
        remaining -= added;
        if (!remaining) break;
      }
      if (!remaining) break;
    }
  }
  if (remaining > 0) throw seedError('FLEET_CANNOT_SUPPORT_MINIMUM_DEMO_BOOKINGS');
  for (const { day, offset, r, slots } of days) {
    for (const { bucket, count, routes } of slots) {
      for (let slot = 0; slot < count; slot++) {
        const code = pick(r, routes), service = weighted(r, SERVICES[bucket.truckType]), time = weighted(r, TIMES);
        const pm = /PM/.test(time);
        const options = rates.filter((rate) => rate.truckTypeId === bucket.truckType && rate.locationCode === code);
        const timed = options.filter((rate) => /\(PM\)/i.test(rate.name) === pm);
        const choices = timed.length ? timed : options;
        const twoHelpers = choices.filter((rate) => /2\s*helpers/i.test(rate.name));
        const rate = service === 'Lipat Bahay' && twoHelpers.length && r() < 0.3 ? pick(r, twoHelpers)
          : pick(r, choices.filter((rate) => !twoHelpers.includes(rate)).length ? choices.filter((rate) => !twoHelpers.includes(rate)) : choices);
        const isBusiness = ['Office Pull Out', 'Corporate Delivery'].includes(service);
        // A few businesses book again and again; people mostly book once.
        const customer = isBusiness ? businesses[Math.floor(r() * r() * businesses.length)] : people[Math.floor(r() * people.length)];
        const [fromArea, toArea] = ROUTES[code];
        const condo = service === 'Unit to Unit Transfer';
        const pickup = address(r, fromArea, { condo, business: isBusiness });
        const delivery = condo ? address(r, fromArea, { condo }) : address(r, toArea, { business: isBusiness });
        let state;
        if (offset < 0) state = r() < 0.06 ? 'cancelled' : 'completed';
        else if (offset === 0) state = 'assigned';
        else state = r() < 0.04 ? 'cancelled' : r() < (offset <= 3 ? 0.8 : 0.35) ? 'assigned' : 'unassigned';
        const age = -offset;
        const paid = state === 'completed' && r() < (age > 14 ? 0.97 : age > 2 ? 0.8 : 0.5);
        const refunded = paid && r() < 0.025;
        let lead = 1 + Math.floor(r() * r() * 28) + (['Lipat Bahay', 'Office Pull Out'].includes(service) ? 3 : 0);
        let created = datePlus(day, -lead);
        if (created >= anchor) { created = datePlus(anchor, -1 - Math.floor(r() * 2)); lead = daysBetween(created, day); }
        planned.push({
          date: day, time, service, code, truckType: bucket.truckType, garage: bucket.garage,
          rateId: rate.id, rateName: rate.name, rate: Number(rate.rate), state, paid, refunded,
          createdAt: manilaTime(created, 8 + Math.floor(r() * 12), Math.floor(r() * 60)), createdDate: created,
          client: customer.client, fullName: customer.fullName, email: customer.email, contact: customer.contact,
          pickup: pickup.text, delivery: delivery.text, deliveryCity: delivery.city,
          estimatedItems: 8 + Math.floor(r() * 60), itemDetails: pick(r, ITEMS[service]), instructions: pick(r, INSTRUCTIONS),
        });
      }
    }
  }
  const held = new Set(kept);
  for (const item of kept) {
    if (item.date < datePlus(anchor, -HISTORY_DAYS) || item.date > datePlus(anchor, FUTURE_DAYS)) continue;
    const slot = planned.filter((p) => !held.has(p) && p.date === item.date && p.truckType === item.truckType && p.garage === item.garage);
    const twin = slot.find((p) => p.client === item.client && p.createdAt.slice(0, 16) === item.createdAt.slice(0, 16)) ?? slot.find((p) => p.client === item.client) ?? slot[0];
    if (twin) planned[planned.indexOf(twin)] = item; else planned.push(item);
  }
  addDuplicates(planned, held, anchor);
  // Booking numbers follow the day each booking was made, after any real booking that day.
  planned.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const next = {}, used = new Set([...reserved, ...kept.map((item) => item.bookingNo)]);
  for (const item of planned) {
    if (held.has(item)) continue;
    const prefix = item.createdDate.replaceAll('-', '');
    do {
      next[prefix] = (next[prefix] ?? Number(lastNumbers[prefix] ?? 0)) + 1;
      item.bookingNo = `BN-${prefix}-${String(next[prefix]).padStart(5, '0')}`;
    } while (used.has(item.bookingNo));
    item.id = demoBookingId(item.bookingNo, item.createdAt);
    Object.assign(item, bookingDetails(item.bookingNo, item.rate, catalog));
  }
  return planned.sort((a, b) => `${a.date} ${dispatchTime(a.time)} ${a.bookingNo}`.localeCompare(`${b.date} ${dispatchTime(b.time)} ${b.bookingNo}`));
}
/**
 * Spec bms/0078: two open bookings made twice, so the duplicate flag has something to show. The
 * second of each pair takes the first one's client and pickup address.
 */
function addDuplicates(planned, held, anchor) {
  const days = new Map();
  for (const item of planned) {
    if (held.has(item) || item.date <= anchor || item.state !== 'unassigned') continue;
    days.set(item.date, [...(days.get(item.date) ?? []), item]);
  }
  for (const [first, second] of [...days.values()].filter((list) => list.length > 1).slice(0, 2)) {
    for (const field of ['client', 'fullName', 'email', 'contact', 'pickup']) second[field] = first[field];
  }
}
/** What the three seeds write for a planned booking, as of a plan's today. */
function written({ id, createdAt, ...item }, anchor) {
  const assigned = ['assigned', 'completed'].includes(item.state);
  return JSON.stringify([
    Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)),
    assigned && item.date <= anchor, // dispatch: its job order is distributed
    item.state === 'completed' && !item.paid && daysBetween(item.date, anchor) <= 2, // completion: still open
  ]);
}
/**
 * Carry a stored plan over to a new one (spec bms/0045). A booking both plans have keeps its id while
 * nothing about it changes. One that changes (an assigned trip now done) gets a new id, from a later
 * second in the time it was made, so each service replaces its rows. A locked booking (edited or
 * deleted by someone; planDemo's kept) stays exactly as it was planned.
 * taken: ids of every demo booking the ledger still holds; locked: those nobody may replace;
 * rewrite: give every other one a new id, because the seeds write more than they did.
 */
export function rollPlan({ bookings, anchor, saved, taken = new Set(), locked = new Set(), rewrite = false }) {
  const minute = (item) => `${item.bookingNo}|${item.createdAt.slice(0, 16)}`;
  const before = new Map((saved?.bookings ?? []).map((item) => [minute(item), item]));
  return bookings.map((item) => {
    const old = before.get(minute(item));
    if (!old || locked.has(item.id)) return item;
    if (!rewrite && written(old, saved.anchor) === written(item, anchor)) return { ...item, id: old.id, createdAt: old.createdAt };
    for (let second = 0; ; second++) {
      const createdAt = new Date(Date.parse(item.createdAt) + second * 1000).toISOString();
      const id = demoBookingId(item.bookingNo, createdAt);
      if (id !== old.id && !taken.has(id)) return { ...item, id, createdAt };
    }
  });
}
/** What changes the plan: which trucks BMS can book and where they are, never their status. */
export const fleetFingerprint = (trucks) => createHash('sha256').update(JSON.stringify(trucks.map((t) => [t.id, t.truckType, t.garage]).sort())).digest('hex');

// ---- Payment detail completion repeats from the booking row (spec bms/0030) ----

/** Completion's view of a completed demo booking's payment, from what booking recorded. */
export function paymentFor(booking) {
  if (!booking.paymentHold) return unit(`payment:${booking.id}`) < 0.5 ? 'pending' : 'unpaid';
  if (Number(booking.version) >= 5) return 'refunded';
  return unit(`payment:${booking.id}`) < 0.08 ? 'partial' : 'paid';
}
/** What the client still owes after the down payment: what a paid booking's collection is for. */
export const balanceDue = (booking) => money(Number(booking.amount) - Number(booking.downpayment ?? 0));

// ---- Rows the seed owns ----

export const KEYS = {
  bookings: 'id', internal_booking_commands: 'command_id', approval_audit_events: 'id',
  dispatch_assignments: 'id', dispatch_job_orders: 'id', work_outcomes: 'booking_uuid',
  collections: 'id', refunds: 'id', refund_requests: 'id', daily_submissions: 'date',
  // Spec bms/0078
  notifications: 'id', bms_pre_trip_inspections: 'id', bms_pre_trip_starts: 'id', bms_pre_trip_hold_reviews: 'id',
  bms_pre_trip_vmms_outbox: 'event_id', vmms_maintenance_holds: 'id', crew_leave_requests: 'id', crew_leave_events: 'id',
  driver_license_renewal_requests: 'id', driver_license_reminders: 'id', vrms_repairs: 'repair_ticket_id',
  daily_sales_transactions: 'id', daily_sales_reports: 'id', bms_utilization_vmms_outbox: 'event_id',
};
/** Tables where an edit through the app moves updated_at away from created_at. */
const EDITABLE = ['bookings', 'dispatch_assignments', 'dispatch_job_orders', 'work_outcomes'];

/** Every record any seed run inserted, from the ledger. */
export async function ownedRecords(db) {
  const { rows } = await db.query('SELECT table_name, record_id FROM bms_demo_seed_records');
  return new Set(rows.map((row) => `${row.table_name}:${row.record_id}`));
}
/**
 * Insert a demo row once. A row the seed inserted before is never written again, even when someone
 * edited or deleted it since; a row that already exists and isn't the seed's always wins.
 */
export async function insertOwned(db, owned, table, row, bookingId) {
  const pk = KEYS[table];
  if (!pk) throw seedError('INVALID_SEED_TABLE');
  const recordId = String(row[pk]), key = `${table}:${recordId}`;
  if (owned.has(key)) return false;
  const names = Object.keys(row);
  if (names.some((name) => !/^\w+$/.test(name))) throw seedError('INVALID_SEED_COLUMN');
  const result = await db.query(`INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT DO NOTHING`, names.map((n) => row[n]));
  if (!result.rowCount) return false;
  await db.query('INSERT INTO bms_demo_seed_records(dataset_key,table_name,record_id,booking_uuid,row_hash) VALUES($1,$2,$3,$4,$5)',
    [DATASET, table, recordId, bookingId, createHash('sha256').update(JSON.stringify(row)).digest('hex')]);
  owned.add(key);
  return true;
}
/**
 * Remove the demo rows of bookings that are no longer part of the demo (an older dataset or plan),
 * children first. A booking keeps all its rows here when any of them was edited after the seed.
 */
export async function removeStale(db, keep, order) {
  const { rows } = await db.query('SELECT table_name, record_id, booking_uuid FROM bms_demo_seed_records');
  const byBooking = new Map();
  for (const row of rows) if (row.booking_uuid !== NO_BOOKING && !keep(row.booking_uuid)) byBooking.set(row.booking_uuid, [...(byBooking.get(row.booking_uuid) ?? []), row]);
  let removed = 0, kept = 0;
  for (const [, records] of byBooking) {
    let edited = false;
    for (const record of records.filter((r) => EDITABLE.includes(r.table_name))) {
      const result = await db.query(`SELECT updated_at <> created_at AS edited FROM ${record.table_name} WHERE ${KEYS[record.table_name]}::text=$1`, [record.record_id]);
      if (result.rows[0]?.edited) edited = true;
    }
    if (edited) { kept++; continue; }
    await db.query('SAVEPOINT demo_remove');
    try {
      for (const table of order) for (const record of records.filter((r) => r.table_name === table)) {
        await db.query(`DELETE FROM ${table} WHERE ${KEYS[table]}::text=$1`, [record.record_id]);
        await db.query('DELETE FROM bms_demo_seed_records WHERE table_name=$1 AND record_id=$2', [table, record.record_id]);
      }
      await db.query('RELEASE SAVEPOINT demo_remove');
      removed++;
    } catch {
      // Something else points at the row (a notification, a newer record): keep the booking's rows.
      await db.query('ROLLBACK TO SAVEPOINT demo_remove');
      kept++;
    }
  }
  return { removed, kept };
}

export async function transaction(db, work) {
  await db.query('BEGIN');
  try { const result = await work(); await db.query('COMMIT'); return result; }
  catch (error) { await db.query('ROLLBACK'); throw error; }
}
/** Run queries one after another (a pg client takes one query at a time). */
export async function queries(db, list) {
  const results = [];
  for (const [sql, values] of list) results.push(await db.query(sql, values));
  return results;
}
/** Read a BMS service's internal API with the shared service key, retrying while it starts. */
export async function internal(root, path, { attempts = 5, body } = {}) {
  const key = process.env.BMS_INTERNAL_SERVICE_KEY;
  if (!root || !key) throw seedError('INTERNAL_API_SETTINGS_REQUIRED');
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(new URL(path, root), {
        headers: { 'x-bms-service-key': key, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000),
      });
      if (response.ok) return await response.json();
      if (response.status < 500) throw seedError(`INTERNAL_API_${response.status}`);
    } catch (error) { if (error.seedCode) throw error; }
    if (attempt >= attempts) throw seedError('BMS_SERVICE_UNAVAILABLE_START_IT_FIRST');
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
  }
}
/** The service's own built auth client (dist), as the running service uses it. */
export function serviceAuth() {
  const require = createRequire(import.meta.url);
  require('reflect-metadata');
  const { AssertionSigner, ServiceTokenClient } = require('../dist/src/auth/verify');
  const { DirectoryClient } = require('../dist/src/auth/directory.client');
  const internalUrl = process.env.AUTH_INTERNAL_URL;
  const signer = AssertionSigner.create({ clientId: 'bms', privateKey: process.env.AUTH_CLIENT_PRIVATE_KEY, issuer: process.env.AUTH_ISSUER });
  const tokens = async (audience, scope) => new ServiceTokenClient({ tokenUrl: `${internalUrl}/auth/token`, signer: await signer, audience, scope });
  return {
    async directory() { return new DirectoryClient(await tokens('AUTH', 'directory.read'), { internalUrl }); },
    /** The open repair VRMS holds for a truck, if any (route C5). */
    async activeRepair(vehicleId) {
      const client = await tokens('VRMS', 'repair.status.read');
      return client.withToken(async (token) => {
        const response = await fetch(new URL(`/vrms/integrations/bms/vehicles/${vehicleId}/active-repair`, process.env.SUITE_GATEWAY_INTERNAL_URL), {
          headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw seedError('VRMS_UNAVAILABLE');
        return response.json();
      });
    },
    /** Every VMMMS truck with the BMS truck type it can be booked as and its garage name. */
    async fleet() {
      const client = await tokens('VMMS', 'fleet.read');
      const get = (path) => client.withToken(async (token) => {
        const response = await fetch(new URL(path, process.env.VMMS_INTERNAL_URL), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
        if (response.status === 401 && (await response.clone().json().catch(() => ({}))).code === 'TOKEN_EXPIRED') {
          const error = new Error('expired'); error.getStatus = () => 401; throw error;
        }
        if (!response.ok) throw seedError('FLEET_UNAVAILABLE');
        return response.json();
      });
      let vehicles, garages;
      try { [{ vehicles }, { garages }] = await Promise.all([get('/vmms/fleet/vehicles'), get('/vmms/fleet/garages')]); }
      catch { throw seedError('FLEET_UNAVAILABLE_START_VMMS_FIRST'); }
      const garageName = new Map(garages.map((g) => [g.id, g.name]));
      return vehicles
        .filter((v) => !/RETIRED|DISPOSED|DECOMMISSIONED|SOLD|INACTIVE/i.test(String(v.status ?? '')))
        .map((v) => ({ id: v.id, plate: v.plateNumber, status: v.status, truckType: truckTypeFor(v), garage: garageName.get(v.garageId) ?? 'Unassigned' }))
        .sort((a, b) => a.plate.localeCompare(b.plate));
    },
  };
}
export function reportSeedFailure(error) {
  const code = error.seedCode ?? (error.code === '42P01' ? 'MIGRATIONS_REQUIRED' : 'DATABASE_OR_CONFIGURATION_ERROR');
  console.error('BMS demo seed failed: ' + code);
  if (!error.seedCode && process.env.SEED_DEBUG) console.error(error);
  process.exitCode = 1;
}
