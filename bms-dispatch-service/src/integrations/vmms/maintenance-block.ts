import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

// Spec bms/0072: shared by the maintenance routes and by dispatch's assignment.
const LOCK_NAMESPACE = 520072;

type Db = Pick<Prisma.TransactionClient, 'vmmsMaintenanceHold'>;

/** One writer per truck until the transaction ends: a hold and an assignment can't both win a date. */
export async function lockTruck(tx: Prisma.TransactionClient, vehicleId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext(${vehicleId}))`;
}

/** Holds and blocks that count right now on any day from `start` to `end`. An expired hold doesn't. */
export function activeMaintenance(db: Db, vehicleId: string, start: string, end: string) {
  return db.vmmsMaintenanceHold.findMany({
    where: {
      vehicleId,
      startDate: { lte: end },
      endDate: { gte: start },
      OR: [{ state: 'CONFIRMED' }, { state: 'PENDING' }, { state: 'HELD', expiresAt: { gt: new Date() } }],
    },
    orderBy: { startDate: 'asc' },
  });
}

export async function assertNoMaintenance(db: Db, vehicleId: string, date: string) {
  const day = date.slice(0, 10);
  const found = await activeMaintenance(db, vehicleId, day, day);
  const block = found.find((item) => item.state === 'CONFIRMED');
  if (block) {
    throw new ConflictException({
      statusCode: 409,
      code: 'VEHICLE_MAINTENANCE_BLOCKED',
      message: `Maintenance scheduled on this date (VMMMS ${block.workOrderNumber}).`,
    });
  }
  const pending = found.find((item) => item.state === 'PENDING');
  if (pending) {
    throw new ConflictException({
      statusCode: 409,
      code: 'VEHICLE_MAINTENANCE_PENDING',
      message: `This truck is blocked for maintenance on this date (VMMMS ${pending.workOrderNumber}).`,
    });
  }
  if (found.length) {
    throw new ConflictException({
      statusCode: 409,
      code: 'VEHICLE_ON_MAINTENANCE_HOLD',
      message: 'Maintenance is being scheduled in VMMMS for this date.',
    });
  }
}
