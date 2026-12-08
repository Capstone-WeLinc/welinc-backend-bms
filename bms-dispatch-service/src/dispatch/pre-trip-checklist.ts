export type PreTripChecklistItem = {
  code: string;
  description: string;
};

export const PRE_TRIP_CHECKLIST = {
  version: 'bms-pretrip-v1',
  status: process.env.BMS_PRE_TRIP_CHECKLIST_STATUS === 'DRAFT' ? 'DRAFT' as const : 'ACTIVE' as const,
  items: [
    { code: 'TIRES_VISIBLE_CONDITION', description: 'Look for visibly flat, damaged, bulging, or unusually worn tires. Do not crawl under the vehicle or attempt repairs.' },
    { code: 'WHEELS_VISIBLE_CONDITION', description: 'Look for visibly missing or displaced wheel fasteners or obvious wheel damage. Do not tighten or remove components.' },
    { code: 'BRAKE_OPERATION_WARNING', description: "Check for brake warnings and abnormal response only using the truck's normal safe pre-departure procedure in a clear area. Do not road-test a suspected defect." },
    { code: 'STEERING_OPERATION_WARNING', description: 'Check for steering warnings or unusual steering feel during a normal stationary/pre-departure check. Do not continue if control feels abnormal.' },
    { code: 'ENGINE_WARNING_OPERATION', description: 'Observe warning indicators and listen for unusual noise or vibration during normal startup. Do not remove covers or touch moving/hot components.' },
    { code: 'VISIBLE_FLUID_LEAKS', description: 'Look from outside the vehicle for fresh or active leaks. Do not crawl underneath or touch unknown fluids.' },
    { code: 'COOLING_SYSTEM_WARNING', description: 'Observe temperature warnings and visible signs of coolant leakage. Never open a radiator or coolant cap while hot.' },
    { code: 'LIGHTS_HORN_ELECTRICAL', description: 'Check required exterior lights, indicators, hazard lights, and horn using normal controls; ask a helper to confirm rear lights when available.' },
    { code: 'VISIBILITY_MIRRORS_WIPERS', description: 'Check that the windshield and mirrors allow clear visibility and that wipers work as expected.' },
    { code: 'FUEL_EXHAUST_WARNING', description: 'Look for visible fuel leaks or abnormal exhaust smoke/odor. Do not touch leaks or inspect hot exhaust components.' },
    { code: 'CAB_RESTRAINTS_LOAD', description: "Check that doors latch, seat belts function, and the load is secured using the truck's normal procedure." },
    { code: 'SAFETY_EQUIPMENT_PRESENT', description: 'Confirm required truck-specific safety equipment is present and accessible, where applicable.' },
  ] satisfies PreTripChecklistItem[],
};

export const PRE_TRIP_SEVERITY_BY_VERSION = {
  'bms-pretrip-v1': {
    TIRES_VISIBLE_CONDITION: 'CRITICAL',
    WHEELS_VISIBLE_CONDITION: 'CRITICAL',
    BRAKE_OPERATION_WARNING: 'CRITICAL',
    STEERING_OPERATION_WARNING: 'CRITICAL',
    VISIBLE_FLUID_LEAKS: 'CRITICAL',
    FUEL_EXHAUST_WARNING: 'CRITICAL',
    ENGINE_WARNING_OPERATION: 'HIGH',
    COOLING_SYSTEM_WARNING: 'HIGH',
    LIGHTS_HORN_ELECTRICAL: 'HIGH',
    VISIBILITY_MIRRORS_WIPERS: 'HIGH',
    CAB_RESTRAINTS_LOAD: 'HIGH',
    SAFETY_EQUIPMENT_PRESENT: 'HIGH',
  },
} as const satisfies Record<string, Record<string, 'LOW' | 'HIGH' | 'CRITICAL'>>;
