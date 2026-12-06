import { expandProtectiveMaterials } from './protective-materials-input';

const line = (name: string, quantity: number) => ({ id: name, name, unitPrice: 130, quantity });

describe('expandProtectiveMaterials (spec bms/0065)', () => {
  it('repeats a name once per unit', () => {
    expect(expandProtectiveMaterials([line('Bubble Wrap', 3), line('Packaging Tape', 1)]))
      .toEqual(['Bubble Wrap', 'Bubble Wrap', 'Bubble Wrap', 'Packaging Tape']);
  });
  it('passes plain names through, so older clients keep working', () => {
    expect(expandProtectiveMaterials(['Cling Wrap', 'Cling Wrap'])).toEqual(['Cling Wrap', 'Cling Wrap']);
  });
  it('accepts the limits 1 and 50', () => {
    expect(expandProtectiveMaterials([line('Box', 1)])).toHaveLength(1);
    expect(expandProtectiveMaterials([line('Box', 50)])).toHaveLength(50);
  });
  it.each([0, 51, 1.5, -2])('leaves a line with quantity %s as it is so validation rejects it', (quantity) => {
    expect(expandProtectiveMaterials([line('Box', quantity)])).toEqual([line('Box', quantity)]);
  });
  it('leaves a line with no name as it is', () => {
    expect(expandProtectiveMaterials([{ quantity: 2 }])).toEqual([{ quantity: 2 }]);
  });
  it('returns a non-array untouched', () => {
    expect(expandProtectiveMaterials('Box')).toBe('Box');
  });
});
