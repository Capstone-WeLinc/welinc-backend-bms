import { duplicatesById, isDuplicate, pairKey } from './duplicates';

const base = { id: 'a', date: '2026-12-15', contact: '0917 123 4567', email: 'maria@example.com', pickupAddress: '25 Mabini St., Quezon City' };
const other = { ...base, id: 'b' };

describe('possible duplicate bookings', () => {
  it('matches on number or email, with the date and pickup address', () => {
    expect(isDuplicate(base, { ...other, contact: '+63 917-123-4567', email: null, pickupAddress: '25 mabini street quezon city' })).toBe(true);
    expect(isDuplicate(base, { ...other, contact: '0999 000 0000', email: 'MARIA@example.com ' })).toBe(true);
  });

  it('does not match another date, address or client, or empty details', () => {
    expect(isDuplicate(base, { ...other, date: '2026-12-22' })).toBe(false);
    expect(isDuplicate(base, { ...other, pickupAddress: '8 Rizal Ave., Manila' })).toBe(false);
    expect(isDuplicate(base, { ...other, contact: '0999 000 0000', email: 'ana@example.com' })).toBe(false);
    expect(isDuplicate({ ...base, contact: null, email: null }, { ...other, contact: null, email: null })).toBe(false);
    expect(isDuplicate({ ...base, pickupAddress: null }, { ...other, pickupAddress: null })).toBe(false);
  });

  it('leaves out a pair marked as not a duplicate', () => {
    expect(Object.keys(duplicatesById([base, other], new Set()))).toEqual(['a', 'b']);
    expect(duplicatesById([base, other], new Set([pairKey('b', 'a').join(':')]))).toEqual({});
  });
});
