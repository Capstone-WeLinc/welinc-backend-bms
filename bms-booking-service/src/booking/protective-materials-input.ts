/** One protective material on a new booking, with how many units (spec bms/0065). */
export type MaterialLineInput = { id: string; name: string; unitPrice: number; quantity: number };

const MAX_QUANTITY = 50;

/**
 * A booking stores protective materials as the material's name repeated once per unit, and every reader
 * (cost lines, completion, the Wix webhook) already counts them that way. The booking form sends one
 * { id, name, unitPrice, quantity } per material; this turns it into that stored form.
 *
 * Plain names pass through, so older clients keep working. Anything else that is not a valid line is
 * left as it is, so validation rejects it. unitPrice is not used: prices come from the catalog.
 */
export function expandProtectiveMaterials(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [item];
    const { name, quantity } = item as Partial<MaterialLineInput>;
    const valid = typeof name === 'string' && name.trim() !== '' && name.length <= 150
      && typeof quantity === 'number' && Number.isInteger(quantity) && quantity >= 1 && quantity <= MAX_QUANTITY;
    return valid ? Array<string>(quantity).fill(name) : [item];
  });
}
