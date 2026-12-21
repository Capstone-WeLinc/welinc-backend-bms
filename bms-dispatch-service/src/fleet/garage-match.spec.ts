import { truckInGarage } from './garage-match';

describe('truckInGarage', () => {
  it('accepts a truck from the same garage, ignoring case and spaces', () => {
    expect(truckInGarage('Marikina', 'marikina ')).toBe(true);
  });
  it('rejects a truck from another garage', () => {
    expect(truckInGarage('Cavite Branch', 'Marikina')).toBe(false);
  });
  it('accepts a truck VMMMS has no garage for', () => {
    expect(truckInGarage(null, 'Marikina')).toBe(true);
    expect(truckInGarage('', 'Marikina')).toBe(true);
  });
  it('accepts when no garage is chosen yet', () => {
    expect(truckInGarage('Cavite Branch', '')).toBe(true);
  });
});
