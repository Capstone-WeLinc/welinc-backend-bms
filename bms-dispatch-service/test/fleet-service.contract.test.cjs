const test = require('node:test');
const assert = require('node:assert/strict');
const { ServiceUnavailableException } = require('@nestjs/common');
const { FleetService, parseAvailabilityQuery } = require('../dist/src/fleet/fleet.service.js');

const vehicleId = '11111111-1111-4111-8111-111111111111';
const driverId = '22222222-2222-4222-8222-222222222222';
const helperId = '33333333-3333-4333-8333-333333333333';
const helperUser = '55555555-5555-4555-8555-555555555555';
const newHelperUser = '66666666-6666-4666-8666-666666666666';
const person = (id, name, roles, extra = {}) => ({ id, name, email: `${id.slice(0, 4)}@example.test`, phone: '+639170000000', roles, temporaryRoles: [], isActive: true, deleted: false, erased: false, ...extra });
/** The Auth directory: everyone who holds a BMS role (spec bms/0012). */
const directory = (people = [person(helperUser, 'Sample Helper', ['HELPER'])]) => ({ lookup: async () => new Map(), roster: async () => people });

class FakeFleetProvider {
  constructor() {
    this.driver = {
      id: driverId, userId: '77777777-7777-4777-8777-777777777777', fullName: 'Demo Driver', status: 'Available',
      licenseNo: 'LIC-1', licenseType: 'Professional', contact: '09170000000', email: 'driver@example.test',
      address: 'Manila', emergencyName: 'Contact', emergencyContact: '09171111111',
    };
    this.vehicleStatus = 'AVAILABLE';
  }
  async garages() { return [{ id: 'garage-1', name: 'Test Garage' }]; }
  async vehicles() { return [{ id: vehicleId, plateNumber: 'TEST-001', alias: 'Unit test', type: '6W 14ft. with Lifter', status: this.vehicleStatus, requiredHelpers: 1, capacity: '1,000 kg' }]; }
  async drivers() { return [this.driver]; }
  async assignmentResources() {
    return {
      vehicle: { id: vehicleId, status: this.vehicleStatus, plateNumber: 'TEST-001', requiredHelpers: 1 },
      driver: { id: driverId, status: 'Available' },
    };
  }
  async updateDriver(id, body) { this.driver = { ...this.driver, ...body }; return this.driver; }
  fleetSource() { return { offline: false, updatedAt: null }; }
  async close() {}
}

const booking = {
  id: '44444444-4444-4444-8444-444444444444', bookingId: 'WL-TEST-1', bookingNo: 'BN-TEST-0001',
  client: 'Sample Client', service: 'Corporate Delivery', date: '2026-11-05', status: 'Assigned', version: 1,
  amount: 1200, pickupAddress: 'NCR pickup', deliveryAddress: 'NCR delivery', preferredTime: '08:00', deliveryLocation: 'NC — NCR to NCR',
};
const assignment = (overrides = {}) => ({
  id: booking.id, bookingUuid: booking.id, serviceDate: booking.date, dispatchTime: '08:00',
  vehicleId, driverId, helperIds: [helperId], state: 'CONFIRMED', ...overrides,
});
/**
 * The database and booking service as the fleet service sees them. Confirmed assignments honour the
 * `serviceDate >= today` filter and the latest-before-today query the way Postgres would (spec
 * bms/0032); `asked` records every booking lookup, which must never be the whole list.
 */
function dependencies(provider, assignments = [assignment()], bookingRows = [booking]) {
  const asked = [];
  const onVehicle = (row, filter) => typeof filter !== 'string' || row.vehicleId === filter;
  return {
    provider,
    asked,
    bookings: {
      list: async () => { throw new Error('vehicle availability must not load every booking'); },
      byIds: async (ids) => { asked.push([...ids]); return bookingRows.filter((row) => ids.includes(row.id)); },
    },
    prisma: {
      preTripStart: { findMany: async () => [] },
      dispatchAssignment: { findMany: async ({ select, where }) => {
        if (where?.state === 'CONFIRMED') {
          assert.ok(where.serviceDate?.gte, 'availability reads assignments from today onward only');
          return assignments
            .filter((row) => row.state === 'CONFIRMED' && row.vehicleId && row.serviceDate >= where.serviceDate.gte && onVehicle(row, where.vehicleId))
            .sort((a, b) => a.serviceDate.localeCompare(b.serviceDate) || String(a.dispatchTime).localeCompare(String(b.dispatchTime)));
        }
        return select?.vehicleId ? [{ vehicleId, driverId, helperIds: [helperId] }] : select?.driverId ? [{ driverId }] : [];
      } },
      // SELECT DISTINCT ON (vehicle_id) ... WHERE service_date < today [AND vehicle_id = id]
      $queryRaw: async (strings, today, vehicleFilter) => {
        const only = vehicleFilter?.values?.[0];
        const latest = new Map();
        for (const row of assignments) {
          if (row.state !== 'CONFIRMED' || !row.vehicleId || row.serviceDate >= today || (only && row.vehicleId !== only)) continue;
          const seen = latest.get(row.vehicleId);
          if (!seen || row.serviceDate > seen.serviceDate) latest.set(row.vehicleId, row);
        }
        return [...latest.values()];
      },
      dispatchJobOrder: { findMany: async () => [{ bookingUuid: booking.id, jobOrderNo: 'JO-TEST-0001' }] },
      vehicleAvailabilitySampleVehicle: { findMany: async () => [] },
      helper: { findMany: async () => [{ id: helperId, userId: helperUser, isActive: true, crewStatus: 'Available' }] },
    },
    availability: {
      forDate: async (_type, ids) => new Map(ids.map((id) => [id, {
        status: id === driverId ? 'On Duty' : 'Available',
        reason: null,
        availabilityWeekdays: {},
        availabilityIsSet: true,
      }])),
      assertAssignmentAvailability: async () => {},
    },
  };
}

test('BMS fleet contract maps provider data and delegates BMS-only driver edits', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);

  assert.deepEqual(await service.garages(), [{ id: 'garage-1', name: 'Test Garage' }]);
  assert.equal((await service.vehicles())[0].isAssigned, true);
  assert.equal((await service.drivers())[0].status, 'On Duty');

  const driver = await service.updateDriver(driverId, {
    licenseNo: 'LIC-2', licenseType: 'Professional', licenseExpiry: '2028-10-01',
    address: 'Quezon City', status: 'Available',
    emergencyName: 'New Contact', emergencyContact: '09173333333',
  });
  assert.equal(driver.licenseNo, 'LIC-2');
  assert.equal(driver.licenseExpiry, '2028-10-01');
  assert.equal(driver.address, 'Quezon City');
  assert.equal('joinDate' in driver, false, 'join date is no longer kept (spec bms/0017)');
  assert.equal(driver.emergencyName, 'New Contact');
  assert.equal(driver.emergencyContact, '09173333333');
  assert.deepEqual(await service.checkAssignment(vehicleId, driverId, [helperId]), { plateNumber: 'TEST-001' });
});

test('a Subcon assignment checks only its helpers, with no truck or driver of ours', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  assert.deepEqual(await service.checkAssignment(null, null, [helperId]), { plateNumber: null });
  await assert.rejects(service.checkAssignment(null, null, []), /Required helpers are missing/);
  await assert.rejects(service.checkAssignment(vehicleId, null, [helperId]), /persisted fleet and crew IDs/);
});

test('name, email and contact number are edited in the portal, never in BMS', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  for (const field of ['fullName', 'email', 'contact']) {
    await assert.rejects(service.updateDriver(driverId, { [field]: 'x' }), /edited in the portal/);
    await assert.rejects(service.updateHelper(helperId, { [field]: 'x' }), /edited in the portal/);
  }
});

test('helpers are everyone with the Helper role in Auth, with the account name, email and phone', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const rows = [{ id: helperId, userId: helperUser, isActive: true, crewStatus: 'Available' }];
  let created;
  deps.prisma.helper.findMany = async ({ where }) => rows.filter((row) => where.userId.in.includes(row.userId));
  deps.prisma.helper.createMany = async ({ data }) => { created = data; rows.push({ id: '88888888-8888-4888-8888-888888888888', isActive: true, crewStatus: 'Available', ...data[0] }); };
  const people = [
    person(helperUser, 'Sample Helper', ['HELPER']),
    person(newHelperUser, 'Another Helper', ['HELPER']),
    person('99999999-9999-4999-8999-999999999999', 'Temporary Helper', ['HELPER'], { temporaryRoles: ['HELPER'] }),
    person('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'An Admin', ['ADMIN']),
  ];
  const service = new FleetService(deps.prisma, directory(people), deps.bookings, provider, deps.availability);
  const helpers = await service.helpers();
  assert.deepEqual(created, [{ userId: newHelperUser }], 'a new account gets its BMS row by itself');
  assert.deepEqual(helpers.map((helper) => helper.fullName), ['Another Helper', 'Sample Helper']);
  assert.equal(helpers[1].userId, helperUser);
  assert.equal(helpers[1].contact, '+639170000000');
  assert.equal(helpers[1].email, `${helperUser.slice(0, 4)}@example.test`);
  for (const gone of ['empId', 'initials', 'totalTrips']) assert.equal(gone in helpers[1], false);
});

test('a helper who lost the role in Auth cannot be assigned', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory([]), deps.bookings, provider, deps.availability);
  await assert.rejects(service.checkAssignment(vehicleId, driverId, [helperId]), /Helper is unavailable/);
});

test('crew edits allow a seeded helper to keep or clear optional fields', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  let saved;
  deps.prisma.helper.findUnique = async () => ({ id: helperId, userId: helperUser, isActive: true });
  deps.prisma.helper.update = async ({ data }) => { saved = data; };
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  await service.updateHelper(helperId, { emergencyName: '', emergencyContact: '' });
  for (const field of ['emergencyName', 'emergencyContact']) assert.equal(saved[field], null);
});

test('BMS fleet contract propagates provider outages instead of hiding them', async () => {
  const provider = new FakeFleetProvider();
  provider.assignmentResources = async () => { throw new ServiceUnavailableException('Fake fleet provider unavailable'); };
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  await assert.rejects(service.checkAssignment(vehicleId, driverId, [helperId]), ServiceUnavailableException);
});

test('vehicle availability contains only real fleet vehicles and embeds confirmed crew and assignment details', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  const rows = await service.vehicleAvailability();
  const real = rows.find((row) => row.id === vehicleId);
  assert.equal(real.driver.name, 'Demo Driver');
  assert.equal(real.helpers[0].name, 'Sample Helper');
  assert.equal(real.currentAssignment.jobOrderNumber, 'JO-TEST-0001');
  assert.equal(real.currentAssignment.bookingNumber, 'BN-TEST-0001');
  assert.equal(rows.length, 1);
  await assert.rejects(service.vehicleAvailabilityDetails('b1f00000-0000-4000-8000-000000000003'), /Vehicle not found/);
});

test('under maintenance and repair vehicles cannot be assigned', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  for (const [status, reason] of [
    ['UNDER_MAINTENANCE', /Vehicle is under maintenance/],
    ['UNDER_REPAIR', /Vehicle is under repair/],
  ]) {
    provider.vehicleStatus = status;
    await assert.rejects(service.checkAssignment(vehicleId, driverId, [helperId]), reason);
  }
});

// Spec bms/0032: availability counts in the database and reads only the bookings it shows.
const bookingFor = (id, no, date, location = 'NC — NCR to NCR') => ({ ...booking, id, bookingId: `WL-${no}`, bookingNo: no, date, deliveryLocation: location });
const pastBooking = bookingFor('a0000000-0000-4000-8000-000000000001', 'BN-PAST', '2000-01-01');
const nextBooking = bookingFor('a0000000-0000-4000-8000-000000000002', 'BN-NEXT', '2999-01-01');
const laterBooking = bookingFor('a0000000-0000-4000-8000-000000000003', 'BN-LATER', '2999-01-02', 'CL — Central Luzon');

test('a truck shows its next job and the ones after it, and only those bookings are read', async () => {
  const provider = new FakeFleetProvider();
  const deps = dependencies(provider, [
    assignment({ bookingUuid: pastBooking.id, serviceDate: pastBooking.date }),
    assignment({ bookingUuid: nextBooking.id, serviceDate: nextBooking.date }),
    assignment({ bookingUuid: laterBooking.id, serviceDate: laterBooking.date }),
  ], [pastBooking, nextBooking, laterBooking]);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  const [row] = await service.vehicleAvailability();
  assert.equal(row.currentAssignment.bookingNumber, 'BN-NEXT');
  assert.deepEqual(row.upcomingSchedule, [{ date: '2999-01-02', time: '08:00', bookingNumber: 'BN-LATER', locationCode: 'CL' }]);
  assert.deepEqual(deps.asked, [[nextBooking.id, laterBooking.id]], 'the finished job is never read');
});

test('a truck with nothing ahead shows its latest finished job', async () => {
  const provider = new FakeFleetProvider();
  const older = bookingFor('a0000000-0000-4000-8000-000000000004', 'BN-OLDER', '1999-01-01');
  const deps = dependencies(provider, [
    assignment({ bookingUuid: older.id, serviceDate: older.date }),
    assignment({ bookingUuid: pastBooking.id, serviceDate: pastBooking.date }),
  ], [older, pastBooking]);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  const [row] = await service.vehicleAvailability();
  assert.equal(row.currentAssignment.bookingNumber, 'BN-PAST');
  assert.deepEqual(row.upcomingSchedule, []);
  assert.deepEqual(deps.asked, [[pastBooking.id]]);
});

const truck = (index) => `c0000000-0000-4000-8000-00000000000${index}`;
function fleetOf(count) {
  const provider = new FakeFleetProvider();
  const garages = ['North', 'South', 'North'];
  provider.vehicles = async () => Array.from({ length: count }, (_, index) => ({
    id: truck(index), plateNumber: `PLT-00${index}`, alias: '', type: index % 2 ? '10ft. Closed Van' : '6W 14ft. with Lifter',
    status: index === 2 ? 'UNDER_REPAIR' : 'AVAILABLE', requiredHelpers: 1, capacity: '1,000 kg',
    garage: garages[index % 3], brand: 'Isuzu', model: index === 1 ? 'Elf' : 'Forward',
  }));
  return provider;
}

test('one page of the fleet, with the search and filters applied on the server', async () => {
  const provider = fleetOf(5);
  const deps = dependencies(provider, [
    assignment({ vehicleId: truck(0), bookingUuid: nextBooking.id, serviceDate: nextBooking.date }),
    assignment({ vehicleId: truck(3), bookingUuid: laterBooking.id, serviceDate: laterBooking.date }),
  ], [nextBooking, laterBooking]);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  const page = (query) => service.vehicleAvailabilityPage(parseAvailabilityQuery(query));
  const plates = (answer) => answer.vehicles.map((row) => row.plateNumber);

  const first = await page({ page: '1', pageSize: '2' });
  assert.equal(first.total, 5);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 2);
  assert.deepEqual(plates(first), ['PLT-000', 'PLT-001']);
  assert.deepEqual(first.garages, ['North', 'South', 'North', 'North', 'South'], 'filter menus cover the whole fleet');
  assert.equal(first.types.length, 5);
  assert.ok(first.fleet, 'still says where the fleet came from (spec bms/0026)');
  assert.deepEqual(deps.asked.at(-1), [nextBooking.id], 'only the trucks on this page read their bookings');

  assert.deepEqual(plates(await page({ page: '1', status: 'Under Repair' })), ['PLT-002']);
  assert.deepEqual(plates(await page({ page: '1', garage: 'South' })), ['PLT-001', 'PLT-004']);
  assert.deepEqual(plates(await page({ page: '1', type: '10ft. Closed Van' })), ['PLT-001', 'PLT-003']);
  assert.deepEqual(plates(await page({ page: '1', search: 'ELF' })), ['PLT-001'], 'search ignores case, like the page did');
  assert.equal((await page({ page: '1', search: 'demo driver' })).total, 2, 'search finds the assigned driver');
  const last = await page({ page: '9', pageSize: '2' });
  assert.equal(last.page, 3, 'a page past the end shows the last page');
  assert.deepEqual(plates(last), ['PLT-004']);
});

test('page and filter values are checked', () => {
  assert.deepEqual(parseAvailabilityQuery({ page: '2' }), { page: 2, pageSize: 12, search: '', status: 'All', garage: 'All', type: 'All' });
  for (const bad of [{ page: '0' }, { page: '1.5' }, { page: 'x' }, { page: '1', pageSize: '0' }, { page: '1', pageSize: '49' }, { page: '1', status: 'Lost' }, { page: '1', search: 'x'.repeat(101) }]) {
    assert.throws(() => parseAvailabilityQuery(bad), /Invalid/);
  }
});

test('one truck\'s details read only that truck', async () => {
  const provider = fleetOf(3);
  const deps = dependencies(provider, [assignment({ vehicleId: truck(1), bookingUuid: nextBooking.id, serviceDate: nextBooking.date })], [nextBooking]);
  const service = new FleetService(deps.prisma, directory(), deps.bookings, provider, deps.availability);
  const row = await service.vehicleAvailabilityDetails(truck(1));
  assert.equal(row.plateNumber, 'PLT-001');
  assert.equal(row.currentAssignment.bookingNumber, 'BN-NEXT');
  assert.deepEqual(deps.asked, [[nextBooking.id]]);
  await assert.rejects(service.vehicleAvailabilityDetails('PLT-001'), /Vehicle not found/);
});
