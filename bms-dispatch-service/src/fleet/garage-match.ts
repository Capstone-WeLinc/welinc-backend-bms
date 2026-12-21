/**
 * Spec bms/0088: a truck belongs to one garage in VMMMS. A truck VMMMS has no garage for matches any garage,
 * so scheduling does not stall until someone fixes the record.
 */
export function truckInGarage(truckGarage: string | null | undefined, garage: string | null | undefined) {
  const own = String(truckGarage ?? '').trim().toLowerCase();
  const wanted = String(garage ?? '').trim().toLowerCase();
  return !own || !wanted || own === wanted;
}
