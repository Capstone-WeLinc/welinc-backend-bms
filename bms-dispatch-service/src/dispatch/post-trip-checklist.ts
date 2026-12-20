import { PRE_TRIP_SEVERITY_BY_VERSION, type PreTripChecklistItem } from './pre-trip-checklist';

// Spec bms/0085: the post-trip checklist reuses the pre-trip item codes with post-trip wording of the
// same meaning, so the approved severity mapping applies to identical codes. A new or differently
// defined item needs a new version and its own approved mapping before delivery.
export const POST_TRIP_CHECKLIST = {
  version: 'bms-posttrip-v1',
  status: process.env.BMS_POST_TRIP_CHECKLIST_STATUS === 'DRAFT' ? 'DRAFT' as const : 'ACTIVE' as const,
  items: [
    { code: 'TIRES_VISIBLE_CONDITION', description: 'After the trip, look for visibly flat, damaged, bulging, or unusually worn tires. Do not crawl under the vehicle or attempt repairs.' },
    { code: 'WHEELS_VISIBLE_CONDITION', description: 'Look for visibly missing or displaced wheel fasteners or obvious wheel damage. Do not tighten or remove components.' },
    { code: 'BRAKE_OPERATION_WARNING', description: "Note any brake warnings or abnormal brake response you noticed during or after the trip. Do not road-test a suspected defect." },
    { code: 'STEERING_OPERATION_WARNING', description: 'Note any steering warnings or unusual steering feel you noticed during or after the trip. Do not drive further if control feels abnormal.' },
    { code: 'ENGINE_WARNING_OPERATION', description: 'Note any warning indicators, unusual noise, or vibration from the engine during or after the trip. Do not remove covers or touch moving/hot components.' },
    { code: 'VISIBLE_FLUID_LEAKS', description: 'Look from outside the vehicle for fresh or active leaks where it was parked. Do not crawl underneath or touch unknown fluids.' },
    { code: 'COOLING_SYSTEM_WARNING', description: 'Note any temperature warnings or visible signs of coolant leakage after the trip. Never open a radiator or coolant cap while hot.' },
    { code: 'LIGHTS_HORN_ELECTRICAL', description: 'Check that exterior lights, indicators, hazard lights, and horn still work using normal controls; ask a helper to confirm rear lights when available.' },
    { code: 'VISIBILITY_MIRRORS_WIPERS', description: 'Check that the windshield and mirrors are intact and clear and that wipers still work as expected.' },
    { code: 'FUEL_EXHAUST_WARNING', description: 'Look for visible fuel leaks or abnormal exhaust smoke/odor after the trip. Do not touch leaks or inspect hot exhaust components.' },
    { code: 'CAB_RESTRAINTS_LOAD', description: "Check that doors latch, seat belts still function, and nothing in the cab or cargo area is damaged or left unsecured using the truck's normal procedure." },
    { code: 'SAFETY_EQUIPMENT_PRESENT', description: 'Confirm the required truck-specific safety equipment is still present and accessible, where applicable.' },
  ] satisfies PreTripChecklistItem[],
};

// Identical item codes keep the severity of `bms-pretrip-v1`; see spec bms/0085.
export const POST_TRIP_SEVERITY_BY_VERSION = {
  'bms-posttrip-v1': PRE_TRIP_SEVERITY_BY_VERSION['bms-pretrip-v1'],
} as const satisfies Record<string, Record<string, 'LOW' | 'HIGH' | 'CRITICAL'>>;
