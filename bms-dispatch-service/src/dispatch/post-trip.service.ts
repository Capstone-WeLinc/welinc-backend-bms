import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BookingClient } from '../booking-client.service';
import { isCancelled, TeamJobOrdersService } from './team-job-orders';
import { POST_TRIP_CHECKLIST, POST_TRIP_SEVERITY_BY_VERSION } from './post-trip-checklist';
import { FLOW_F2_DISABLED_REASON } from '../integrations/vmms/post-trip-vmms-outbox.service';

// Spec bms/0085: a Driver post-trip inspection for a trip with a recorded start, a vehicle-level hold on
// failure that blocks the next trip start, and a failed-only outbox event for VMMMS Operations review.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Actor = { userId: string; role: string };
type Answer = { itemCode: string; passed: boolean; note?: string };

function assertUuid(value: string, label: string): void {
  if (!UUID.test(value)) throw new BadRequestException(`${label} must be a UUID`);
}

function requestBody(value: unknown, allowedKeys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Request body must be an object');
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !allowedKeys.includes(key))) throw new BadRequestException('Request body contains unsupported fields');
  return body;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string') throw new BadRequestException(`${key} is required`);
  return value;
}

function normalizedAnswers(value: unknown): Answer[] {
  const items = POST_TRIP_CHECKLIST.items;
  if (!Array.isArray(value) || value.length !== items.length) throw new BadRequestException('Answer every checklist item');
  const byCode = new Map<string, Answer>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new BadRequestException('Each answer must be an object');
    const item = candidate as Record<string, unknown>;
    if (typeof item.itemCode !== 'string' || typeof item.passed !== 'boolean') throw new BadRequestException('Each answer needs an item code and a pass/fail result');
    if (item.note !== undefined && (typeof item.note !== 'string' || item.note.length > 500)) throw new BadRequestException('Answer notes must be 500 characters or fewer');
    const note = typeof item.note === 'string' ? item.note.trim() : undefined;
    if (!item.passed && !note) throw new BadRequestException('A defect note is required for every failed checklist item');
    if (byCode.has(item.itemCode)) throw new BadRequestException('Checklist item codes must be unique');
    byCode.set(item.itemCode, { itemCode: item.itemCode, passed: item.passed, ...(note ? { note } : {}) });
  }
  if (items.some(({ code }) => !byCode.has(code)) || [...byCode.keys()].some((code) => !items.some((item) => item.code === code))) {
    throw new BadRequestException('Answers must match the current checklist version');
  }
  return items.map(({ code }) => byCode.get(code)!);
}

@Injectable()
export class PostTripService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly team: TeamJobOrdersService,
    private readonly bookings: BookingClient,
  ) {}

  async checklist(bookingUuid: string, actor: Actor) {
    const trip = await this.assertTripDriver(bookingUuid, actor.userId);
    const inspection = await this.prisma.postTripInspection.findUnique({
      where: { tripId: await this.tripIdOf(trip.inspectionId) },
      select: { id: true, outcome: true, answers: true, attested: true, completedAt: true },
    });
    return {
      status: POST_TRIP_CHECKLIST.status,
      version: POST_TRIP_CHECKLIST.version,
      vehicleId: trip.vehicleId,
      vehicleLabel: await this.team.vehicleLabel(trip.vehicleId),
      items: POST_TRIP_CHECKLIST.items,
      submitted: Boolean(inspection),
      latestInspection: inspection,
    };
  }

  async submit(bookingUuid: string, actor: Actor, input: unknown) {
    const body = requestBody(input, ['inspectionId', 'checklistVersion', 'answers', 'attested']);
    const inspectionId = requiredString(body, 'inspectionId');
    const checklistVersion = requiredString(body, 'checklistVersion');
    assertUuid(inspectionId, 'inspectionId');
    if (POST_TRIP_CHECKLIST.status !== 'ACTIVE') {
      throw new ConflictException({ code: 'CHECKLIST_INACTIVE', message: 'The BMS post-trip checklist has not been approved and activated.' });
    }
    if (checklistVersion !== POST_TRIP_CHECKLIST.version) {
      throw new ConflictException({ code: 'CHECKLIST_VERSION_CHANGED', message: 'Refresh to load the current checklist.' });
    }
    if (body.attested !== true) throw new BadRequestException('Driver attestation is required');
    const answers = normalizedAnswers(body.answers);
    const trip = await this.assertTripDriver(bookingUuid, actor.userId);
    const tripId = await this.tripIdOf(trip.inspectionId);
    const payloadHash = createHash('sha256').update(JSON.stringify({ checklistVersion, answers, attested: true })).digest('hex');

    const existing = await this.prisma.postTripInspection.findUnique({ where: { id: inspectionId } });
    if (existing) {
      if (existing.bookingUuid !== bookingUuid || existing.driverUserId !== actor.userId || existing.bodyHash !== payloadHash) {
        throw new ConflictException({ code: 'INSPECTION_ID_REUSED', message: 'This inspection ID was already used with different content.' });
      }
      const hold = await this.prisma.postTripVehicleHold.findUnique({ where: { failedInspectionId: existing.id } });
      return { inspection: existing, hold, duplicate: true };
    }
    await this.assertBookingNotCancelled(bookingUuid);

    const outcome = answers.every((answer) => answer.passed) ? 'PASS' : 'FAIL';
    const now = new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (await tx.postTripInspection.findUnique({ where: { tripId }, select: { id: true } })) {
          throw new ConflictException({ code: 'POST_TRIP_ALREADY_SUBMITTED', message: 'A post-trip inspection was already submitted for this trip.' });
        }
        const inspection = await tx.postTripInspection.create({
          data: {
            id: inspectionId, bookingUuid, tripId,
            driverUserId: actor.userId, driverId: trip.driverId, vehicleId: trip.vehicleId,
            checklistVersion, checklistSnapshot: POST_TRIP_CHECKLIST.items as unknown as Prisma.InputJsonValue,
            answers: answers as unknown as Prisma.InputJsonValue,
            attested: true, outcome, bodyHash: payloadHash, completedAt: now,
          },
        });
        if (outcome === 'PASS') return { inspection, hold: null, duplicate: false };

        const severityMap: Readonly<Record<string, 'LOW' | 'HIGH' | 'CRITICAL'>> | undefined =
          POST_TRIP_SEVERITY_BY_VERSION[checklistVersion as keyof typeof POST_TRIP_SEVERITY_BY_VERSION];
        if (!severityMap) {
          throw new ConflictException({ code: 'SEVERITY_MAPPING_MISSING', message: 'No approved severity mapping exists for this checklist version.' });
        }
        const failedItems = answers.filter((answer) => !answer.passed).map(({ itemCode, note }) => {
          const severity = severityMap[itemCode];
          if (!severity) {
            throw new ConflictException({ code: 'SEVERITY_MAPPING_MISSING', message: `No approved severity exists for checklist item ${itemCode}.` });
          }
          return { itemCode, severity, ...(note && { note }) };
        });
        const hold = await tx.postTripVehicleHold.create({
          data: { id: randomUUID(), vehicleId: trip.vehicleId, tripId, failedInspectionId: inspection.id, raisedAt: now },
        });
        const eventId = randomUUID();
        await tx.postTripVmmsOutbox.create({
          data: {
            eventId,
            inspectionId: inspection.id,
            status: 'BLOCKED',
            blockReason: FLOW_F2_DISABLED_REASON,
            payload: {
              eventId,
              inspectionId: inspection.id,
              tripId,
              vmmsVehicleId: trip.vehicleId,
              checklistVersion,
              completedAt: now.toISOString(),
              failedItems,
            } as Prisma.InputJsonValue,
          },
        });
        return { inspection, hold, duplicate: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2034')) {
        const retry = await this.prisma.postTripInspection.findUnique({ where: { id: inspectionId } });
        if (retry?.bookingUuid === bookingUuid && retry.driverUserId === actor.userId && retry.bodyHash === payloadHash) {
          return { inspection: retry, duplicate: true };
        }
        throw new ConflictException({ code: 'POST_TRIP_ALREADY_SUBMITTED', message: 'A post-trip inspection was already submitted for this trip.' });
      }
      throw error;
    }
  }

  /** Operations/Admin view: this booking's post-trip inspection and any open hold on its vehicle(s). */
  async review(bookingUuid: string) {
    assertUuid(bookingUuid, 'bookingUuid');
    const [assignment, trip, inspection] = await Promise.all([
      this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid } }),
      this.prisma.preTripStart.findUnique({ where: { bookingUuid } }),
      this.prisma.postTripInspection.findFirst({ where: { bookingUuid }, orderBy: { completedAt: 'desc' } }),
    ]);
    const vehicleIds = [...new Set([assignment?.vehicleId, trip?.vehicleId].filter((id): id is string => Boolean(id)))];
    const holds = vehicleIds.length
      ? await this.prisma.postTripVehicleHold.findMany({ where: { vehicleId: { in: vehicleIds }, status: 'OPEN' }, orderBy: { raisedAt: 'desc' } })
      : [];
    const failedInspections = holds.length
      ? await this.prisma.postTripInspection.findMany({ where: { id: { in: holds.map((hold) => hold.failedInspectionId) } } })
      : [];
    const handoff = inspection
      ? await this.prisma.postTripVmmsOutbox.findUnique({
          where: { inspectionId: inspection.id },
          select: {
            eventId: true, inspectionId: true, status: true, blockReason: true, attempts: true,
            lastStatusCode: true, lastError: true, deliveredAt: true, createdAt: true,
          },
        })
      : null;
    const clearable = new Map<string, string | null>();
    for (const hold of holds) clearable.set(hold.id, await this.clearingInspectionId(this.prisma, hold));
    return {
      checklist: { status: POST_TRIP_CHECKLIST.status, version: POST_TRIP_CHECKLIST.version },
      assignedVehicleId: assignment?.vehicleId ?? null,
      tripVehicleId: trip?.vehicleId ?? null,
      inspection: inspection
        ? {
            id: inspection.id, tripId: inspection.tripId, vehicleId: inspection.vehicleId, driverUserId: inspection.driverUserId,
            checklistVersion: inspection.checklistVersion, answers: inspection.answers, outcome: inspection.outcome,
            completedAt: inspection.completedAt, vmmsHandoff: handoff,
          }
        : null,
      vehicleHolds: holds.map((hold) => {
        const failed = failedInspections.find((candidate) => candidate.id === hold.failedInspectionId);
        const failedItems = Array.isArray(failed?.answers)
          ? (failed.answers as Answer[]).filter((answer) => !answer.passed).map(({ itemCode, note }) => ({ itemCode, note }))
          : [];
        return {
          id: hold.id, vehicleId: hold.vehicleId, tripId: hold.tripId, failedInspectionId: hold.failedInspectionId,
          raisedAt: hold.raisedAt, failedItems, clearingInspectionId: clearable.get(hold.id) ?? null,
        };
      }),
    };
  }

  async clearHold(holdId: string, actor: Actor, input: unknown) {
    const body = requestBody(input, ['passingInspectionId', 'reason']);
    const passingInspectionId = requiredString(body, 'passingInspectionId');
    const reasonInput = requiredString(body, 'reason');
    assertUuid(holdId, 'holdId');
    assertUuid(passingInspectionId, 'passingInspectionId');
    if (!['ADMIN', 'OPERATIONS'].includes(actor.role)) throw new ForbiddenException('Operations authorization is required');
    const reason = reasonInput.trim();
    if (!reason || reason.length > 1000) throw new BadRequestException('A hold-clear reason of 1 to 1000 characters is required');
    try {
      return await this.prisma.$transaction(async (tx) => {
        const hold = await tx.postTripVehicleHold.findFirst({ where: { id: holdId, status: 'OPEN' } });
        if (!hold) throw new NotFoundException('Open post-trip vehicle hold not found');
        const eligible = await this.clearingInspectionId(tx, hold);
        if (!eligible || eligible !== passingInspectionId) {
          throw new ConflictException('The latest pre-trip inspection for this vehicle must be a pass completed after the post-trip failure');
        }
        const result = await tx.postTripVehicleHold.updateMany({
          where: { id: hold.id, status: 'OPEN' },
          data: { status: 'CLEARED', clearedBy: actor.userId, clearedAt: new Date(), clearReason: reason, passingInspectionId: eligible },
        });
        if (result.count !== 1) throw new ConflictException('This vehicle hold was already cleared');
        return { cleared: true };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw new ConflictException('The vehicle inspections changed during review. Refresh and retry.');
      }
      throw error;
    }
  }

  /** The passing pre-trip inspection that would satisfy this hold, or null. It must be the vehicle's latest pre-trip inspection and be completed after the hold was raised. */
  private async clearingInspectionId(
    db: Pick<PrismaService, 'preTripInspection'>,
    hold: { vehicleId: string; raisedAt: Date },
  ): Promise<string | null> {
    const latest = await db.preTripInspection.findFirst({
      where: { vehicleId: hold.vehicleId },
      orderBy: { completedAt: 'desc' },
      select: { id: true, outcome: true, completedAt: true },
    });
    return latest && latest.outcome === 'PASS' && latest.completedAt > hold.raisedAt ? latest.id : null;
  }

  private async tripIdOf(startInspectionId: string): Promise<string> {
    const inspection = await this.prisma.preTripInspection.findUnique({ where: { id: startInspectionId }, select: { tripId: true } });
    if (!inspection) throw new ConflictException({ code: 'TRIP_CONTEXT_MISSING', message: 'The trip start has no linked pre-trip inspection.' });
    return inspection.tripId;
  }

  private async assertBookingNotCancelled(bookingUuid: string) {
    let booking;
    try {
      booking = await this.bookings.get(bookingUuid);
    } catch {
      throw new ServiceUnavailableException('The job-order status could not be verified. Try again when dispatch services are available.');
    }
    if (isCancelled(booking)) throw new ConflictException({ code: 'BOOKING_CANCELLED', message: 'A post-trip inspection is not required for a canceled booking.' });
  }

  private async assertTripDriver(bookingUuid: string, userId: string) {
    assertUuid(bookingUuid, 'bookingUuid');
    const member = await this.team.teamMember(userId);
    if (!member.driverId) throw new ForbiddenException('An active BMS driver account is required');
    const trip = await this.prisma.preTripStart.findUnique({ where: { bookingUuid } });
    if (!trip) throw new ConflictException({ code: 'TRIP_NOT_STARTED', message: 'A post-trip inspection needs a recorded trip start.' });
    if (trip.driverUserId !== userId || trip.driverId !== member.driverId) {
      throw new ForbiddenException('Only the driver who started this trip can complete its post-trip inspection');
    }
    return trip;
  }
}
