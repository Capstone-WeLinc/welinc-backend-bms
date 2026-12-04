import { BadRequestException } from '@nestjs/common';

/** One add-on on a post-service record, priced when it was saved (spec bms/0039). */
export type AddOnItem = { name: string; price: number };

/** The statuses a post-service record shows. "Finalized" is a flag, not a status. */
export type PostServiceStatus = 'Pending Review' | 'Returned' | 'Completed' | 'Issue Reported';

/**
 * What a record shows: a returned submission waits on the Driver; otherwise issues stay visible,
 * finalized work is Completed, and open work waits in Pending Review.
 */
export function postServiceStatusOf(record: { issueReported: boolean; finalized: boolean; returned?: boolean }): PostServiceStatus {
  if (record.returned) return 'Returned';
  if (record.issueReported) return 'Issue Reported';
  return record.finalized ? 'Completed' : 'Pending Review';
}

/** Add-on names compared loosely: case, spaces and "×" against "x" (the app wrote "20×20×20 Box"). */
export function addOnKey(name: string) {
  return name.normalize('NFKC').toLowerCase().replace(/×/g, 'x').replace(/\s+/g, '');
}

/** The saved add-on items of a record, read defensively from its JSON column. */
export function storedAddOns(value: unknown): AddOnItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const row = item as { name?: unknown; price?: unknown };
    return typeof row?.name === 'string' && Number.isFinite(Number(row.price)) ? [{ name: row.name, price: Number(row.price) }] : [];
  });
}

const cents = (value: number) => Math.round(value * 100);

/**
 * Prices the add-ons of a save. An add-on the record already had keeps its saved price, so a later
 * catalog change never changes an earlier record; a new one takes the catalog's current price.
 * The catalog is read only when there is a new add-on. Unknown names are refused.
 */
export async function priceAddOns(
  names: string[], stored: AddOnItem[], catalog: () => Promise<AddOnItem[]>,
): Promise<{ items: AddOnItem[]; total: number }> {
  const wanted: string[] = [];
  const seen = new Set<string>();
  for (const name of names.map((item) => item.trim()).filter(Boolean)) {
    if (!seen.has(addOnKey(name))) { seen.add(addOnKey(name)); wanted.push(name); }
  }
  const saved = new Map(stored.map((item) => [addOnKey(item.name), item]));
  const missing = wanted.filter((name) => !saved.has(addOnKey(name)));
  const current = missing.length ? new Map((await catalog()).map((item) => [addOnKey(item.name), item])) : new Map<string, AddOnItem>();
  const unknown = missing.filter((name) => !current.has(addOnKey(name)));
  if (unknown.length) throw new BadRequestException(`Unknown add-on: ${unknown.join(', ')}`);
  const items = wanted.map((name) => {
    const item = saved.get(addOnKey(name)) ?? current.get(addOnKey(name))!;
    return { name: item.name, price: Number(item.price) };
  });
  return { items, total: items.reduce((sum, item) => sum + cents(item.price), 0) / 100 };
}

/** What the client owes in all: the booking amount plus the record's add-ons (spec bms/0039). */
export function amountDueCents(bookingAmount: unknown, addOnTotal: unknown) {
  if (bookingAmount === null || bookingAmount === undefined) return null;
  return cents(Number(bookingAmount)) + cents(Number(addOnTotal ?? 0));
}
