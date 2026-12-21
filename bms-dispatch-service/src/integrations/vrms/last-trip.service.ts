import { BadRequestException, Injectable } from '@nestjs/common';
import { DirectoryClient } from '../../auth/directory.client';
import { BookingClient } from '../../booking-client.service';
import { PrismaService } from '../../prisma.service';
import { CompletionClient } from './completion.client';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

function parseBefore(raw: unknown): Date {
  if (raw === undefined) return new Date();
  if (typeof raw === 'string' && ISO_UTC.test(raw)) {
    const value = new Date(raw);
    // The date check refuses days that don't exist, which Date would roll into the next month
    if (!Number.isNaN(value.getTime()) && value.toISOString().startsWith(raw.slice(0, 10))) return value;
  }
  throw new BadRequestException('before must be an ISO 8601 UTC time ending in Z');
}

/** Route 19: who drove the truck on its last finished trip. No client name, address or rate. */
@Injectable()
export class LastTripService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingClient,
    private readonly completion: CompletionClient,
    private readonly directory: DirectoryClient,
  ) {}

  async lastTrip(vehicleId: string, rawBefore?: unknown) {
    const before = parseBefore(rawBefore);
    const assignments = await this.prisma.dispatchAssignment.findMany({
      where: { vehicleId, state: 'CONFIRMED' },
      select: { bookingUuid: true, driverId: true },
    });
    if (!assignments.length) return { trip: null };

    const work = await this.completion.submittedWork(assignments.map((item) => item.bookingUuid));
    let newest: { bookingUuid: string; endedAt: Date } | undefined;
    for (const item of work) {
      if (!item.submittedAt) continue;
      const endedAt = new Date(item.submittedAt);
      if (endedAt <= before && (!newest || endedAt > newest.endedAt)) newest = { bookingUuid: item.bookingUuid, endedAt };
    }
    if (!newest) return { trip: null };
    const { bookingUuid, endedAt } = newest;

    const started = await this.prisma.preTripStart.findUnique({ where: { bookingUuid }, select: { driverId: true } });
    const driverId = started?.driverId ?? assignments.find((item) => item.bookingUuid === bookingUuid)?.driverId;
    const driver = driverId
      ? await this.prisma.driver.findUnique({ where: { id: driverId }, select: { userId: true, licenseNumber: true } })
      : null;
    if (!driver?.userId) return { trip: null };
    const [people, summaries] = await Promise.all([
      this.directory.lookup([driver.userId]),
      this.bookings.summaries([bookingUuid]),
    ]);
    const driverName = people.get(driver.userId)?.name?.trim();
    const bookingNumber = summaries[0]?.bookingNo || summaries[0]?.bookingId;
    if (!driverName || !bookingNumber) return { trip: null };
    return { trip: { bookingNumber, driverName, licenseNumber: driver.licenseNumber || null, endedAt: endedAt.toISOString() } };
  }
}
