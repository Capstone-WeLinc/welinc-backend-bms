import { FleetService, parseAvailabilityQuery } from './fleet.service';

function make(codingNow: jest.Mock) {
  const service = new FleetService({} as never, {} as never, {} as never, { fleetSource: () => ({}) } as never, {} as never,
    { enabled: true, codingNow } as never);
  const base = (id: string, isAssigned = false) => ({ vehicle: { id, status: 'AVAILABLE', isAssigned }, driver: null, helpers: [], upcoming: [] });
  const stub = service as unknown as { availabilityBase: unknown; availabilityRows: unknown };
  stub.availabilityBase = async () => [base('coded'), base('free'), base('booked', true)];
  stub.availabilityRows = async (bases: Array<{ vehicle: object }>) => bases.map(({ vehicle }) => ({ ...vehicle }));
  return (status: string) => service.vehicleAvailabilityPage(parseAvailabilityQuery({ status }));
}

const coded = () => jest.fn().mockResolvedValue(new Map([['coded', null], ['booked', null]]));
const ids = (answer: { vehicles: Array<{ id?: unknown }> }) => answer.vehicles.map((v) => v.id);

describe('number coding on the availability list', () => {
  it('marks a coded free truck under All and leaves a booked one Assigned', async () => {
    const answer = await make(coded())('All');
    expect(answer.vehicles.filter((v) => 'numberCoding' in v).map((v) => v.id)).toEqual(['coded']);
  });

  it('leaves coded trucks out of Available and lists all of them under Unavailable', async () => {
    const page = make(coded());
    expect(ids(await page('Available'))).toEqual(['free']);
    expect(ids(await page('Unavailable'))).toEqual(['coded', 'booked']);
  });

  it('still loads All when coding cannot be checked, but not Unavailable', async () => {
    const page = make(jest.fn().mockRejectedValue(new Error('down')));
    await expect(page('All')).resolves.toMatchObject({ total: 3, codingUnchecked: true });
    await expect(page('Unavailable')).rejects.toThrow('down');
  });
});
