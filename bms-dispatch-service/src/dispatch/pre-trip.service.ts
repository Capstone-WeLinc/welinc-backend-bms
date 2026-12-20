import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BookingClient } from '../booking-client.service';
import { isCancelled, TeamJobOrdersService } from './team-job-orders';
import { PRE_TRIP_CHECKLIST, PRE_TRIP_SEVERITY_BY_VERSION } from './pre-trip-checklist';
import { TripEligibilityService } from '../integrations/vmms/trip-eligibility.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function manilaToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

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
  if (!Array.isArray(value) || value.length !== PRE_TRIP_CHECKLIST.items.length) {
    throw new BadRequestException('Answer every checklist item');
  }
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
  if (PRE_TRIP_CHECKLIST.items.some(({ code }) => !byCode.has(code)) || [...byCode.keys()].some((code) => !PRE_TRIP_CHECKLIST.items.some((item) => item.code === code))) {
    throw new BadRequestException('Answers must match the current checklist version');
  }
  return PRE_TRIP_CHECKLIST.items.map(({ code }) => byCode.get(code)!);
}

@Injectable()
export class PreTripService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly team: TeamJobOrdersService,
    private readonly bookings: BookingClient,
    private readonly eligibility?: TripEligibilityService,
  ) {}

  async checklist(bookingUuid: string, actor: Actor) {
    const assignment = await this.assertAssignedDriver(bookingUuid, actor.userId);
    if (!assignment.driverId || !assignment.vehicleId) throw new ConflictException('A driver and vehicle must be assigned before inspection');
    const [trip, openHold, vehicleHold, latestInspection] = await Promise.all([
      this.prisma.preTripStart.findUnique({ where: { bookingUuid }, select: { id: true } }),
      this.prisma.preTripHoldReview.findFirst({ where: { bookingUuid, status: 'OPEN' }, select: { id: true } }),
      this.prisma.postTripVehicleHold.findFirst({ where: { vehicleId: assignment.vehicleId, status: 'OPEN' }, select: { id: true } }),
      this.prisma.preTripInspection.findFirst({
        where: {
          bookingUuid,
          driverUserId: actor.userId,
          driverId: assignment.driverId,
          vehicleId: assignment.vehicleId,
        },
        orderBy: { revision: 'desc' },
        select: { id: true, revision: true, outcome: true, answers: true, attested: true, completedAt: true },
      }),
    ]);
    return {
      status: PRE_TRIP_CHECKLIST.status,
      version: PRE_TRIP_CHECKLIST.version,
      vehicleId: assignment.vehicleId,
      vehicleLabel: await this.team.vehicleLabel(assignment.vehicleId),
      items: PRE_TRIP_CHECKLIST.items,
      tripStarted: Boolean(trip),
      openHold: Boolean(openHold),
      // Spec bms/0085: an open post-trip hold on this vehicle blocks trip start; inspection stays allowed.
      vehicleHold: Boolean(vehicleHold),
      latestInspection,
    };
  }

  async submit(bookingUuid: string, actor: Actor, input: unknown) {
    const body = requestBody(input, ['inspectionId', 'checklistVersion', 'answers', 'attested']);
    const inspectionId = requiredString(body, 'inspectionId');
    const checklistVersion = requiredString(body, 'checklistVersion');
    assertUuid(inspectionId, 'inspectionId');
    if (PRE_TRIP_CHECKLIST.status !== 'ACTIVE') throw new ConflictException({ code: 'CHECKLIST_INACTIVE', message: 'The BMS pre-trip checklist has not been approved and activated.' });
    if (checklistVersion !== PRE_TRIP_CHECKLIST.version) throw new ConflictException({ code: 'CHECKLIST_VERSION_CHANGED', message: 'Refresh to load the current checklist.' });
    if (body.attested !== true) throw new BadRequestException('Driver attestation is required');
    const answers = normalizedAnswers(body.answers);
    const assignment = await this.assertAssignedDriver(bookingUuid, actor.userId);
    if (!assignment.driverId || !assignment.vehicleId) throw new ConflictException('A driver and vehicle must be assigned before inspection');
    const payloadHash = createHash('sha256').update(JSON.stringify({ checklistVersion, answers, attested: true })).digest('hex');
    const existing = await this.prisma.preTripInspection.findUnique({ where: { id: inspectionId } });
    if (existing) {
      if (existing.bookingUuid !== bookingUuid || existing.driverUserId !== actor.userId || existing.bodyHash !== payloadHash) {
        throw new ConflictException({ code: 'INSPECTION_ID_REUSED', message: 'This inspection ID was already used with different content.' });
      }
      const hold = await this.prisma.preTripHoldReview.findUnique({ where: { failedInspectionId: existing.id } });
      return { inspection: existing, hold, duplicate: true };
    }

    const outcome = answers.every((answer) => answer.passed) ? 'PASS' : 'FAIL';
    const now = new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (await tx.preTripStart.findUnique({ where: { bookingUuid }, select: { id: true } })) {
          throw new ConflictException({ code: 'TRIP_ALREADY_STARTED', message: 'A trip has already been started for this job order.' });
        }
        const [current, order] = await Promise.all([
          tx.dispatchAssignment.findUnique({ where: { bookingUuid } }),
          tx.dispatchJobOrder.findUnique({ where: { bookingUuid }, select: { state: true } }),
        ]);
        if (!current || current.state !== 'CONFIRMED' || current.driverId !== assignment.driverId || current.vehicleId !== assignment.vehicleId || order?.state !== 'ACTIVE') {
          throw new ConflictException({ code: 'ASSIGNMENT_CHANGED', message: 'The assignment changed. Refresh the job order before submitting.' });
        }
        const latest = await tx.preTripInspection.findFirst({
          where: { bookingUuid },
          orderBy: { revision: 'desc' },
          select: { revision: true, tripId: true },
        });
        const tripId = latest?.tripId ?? randomUUID();
        const inspection = await tx.preTripInspection.create({
          data: {
            id: inspectionId, bookingUuid, tripId, revision: (latest?.revision ?? 0) + 1,
            driverUserId: actor.userId, driverId: current.driverId!, vehicleId: current.vehicleId!,
            checklistVersion, checklistSnapshot: PRE_TRIP_CHECKLIST.items as unknown as Prisma.InputJsonValue,
            answers: answers as unknown as Prisma.InputJsonValue,
            attested: true, outcome, bodyHash: payloadHash, completedAt: now,
          },
        });
        const hold = outcome === 'FAIL'
          ? await tx.preTripHoldReview.create({ data: { id: randomUUID(), bookingUuid, failedInspectionId: inspection.id } })
          : null;
        if (outcome === 'FAIL') {
          const eventId = randomUUID();
          const severityMap: Readonly<Record<string, 'LOW' | 'HIGH' | 'CRITICAL'>> | undefined =
            PRE_TRIP_SEVERITY_BY_VERSION[checklistVersion as keyof typeof PRE_TRIP_SEVERITY_BY_VERSION];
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
          await tx.preTripVmmsOutbox.create({
            data: {
              eventId,
              inspectionId: inspection.id,
              status: 'BLOCKED',
              blockReason: 'FLOW_F_DELIVERY_DISABLED',
              payload: {
                eventId,
                inspectionId: inspection.id,
                tripId,
                vmmsVehicleId: current.vehicleId,
                checklistVersion,
                completedAt: now.toISOString(),
                failedItems,
              } as Prisma.InputJsonValue,
            },
          });
        }
        return { inspection, hold, duplicate: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const retry = await this.prisma.preTripInspection.findUnique({ where: { id: inspectionId } });
        if (retry?.bookingUuid === bookingUuid && retry.driverUserId === actor.userId && retry.bodyHash === payloadHash) {
          return { inspection: retry, duplicate: true };
        }
        throw new ConflictException({ code: 'INSPECTION_CONFLICT', message: 'A newer inspection was submitted. Refresh before trying again.' });
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw new ConflictException({ code: 'INSPECTION_CONFLICT', message: 'The assignment changed during submission. Refresh before trying again.' });
      }
      throw error;
    }
  }

  async start(bookingUuid: string, actor: Actor, input: unknown) {
    const body = requestBody(input, ['inspectionId']);
    const inspectionId = requiredString(body, 'inspectionId');
    assertUuid(inspectionId, 'inspectionId');
    const assignment = await this.assertAssignedDriver(bookingUuid, actor.userId);
    if (!assignment.driverId || !assignment.vehicleId) throw new ConflictException('A driver and vehicle must be assigned before trip start');
    if (PRE_TRIP_CHECKLIST.status !== 'ACTIVE') throw new ConflictException({ code: 'CHECKLIST_INACTIVE', message: 'The BMS pre-trip checklist has not been approved and activated.' });
    // A passing inspection may be completed early, but a new trip can only start on its service date.
    // A repeat of an already-recorded start is handled idempotently and is not re-checked.
    if (!(await this.prisma.preTripStart.findUnique({ where: { bookingUuid }, select: { id: true } }))) {
      const booking = await this.bookings.get(bookingUuid);
      if (String(booking.date ?? '').slice(0, 10) !== manilaToday()) {
        throw new ConflictException({
          code: 'TRIP_START_OUTSIDE_SERVICE_DATE',
          message: 'A trip can only start on the job order service date.',
        });
      }
      if (this.eligibility) {
        await this.eligibility.assertEligible(booking, assignment.vehicleId, assignment.dispatchTime);
      }
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.preTripStart.findUnique({ where: { bookingUuid } });
        if (existing) {
          if (existing.driverUserId === actor.userId && existing.inspectionId === inspectionId) return { trip: existing, duplicate: true };
          throw new ConflictException({ code: 'TRIP_ALREADY_STARTED', message: 'This job order already has a recorded trip start.' });
        }
        const [current, order] = await Promise.all([
          tx.dispatchAssignment.findUnique({ where: { bookingUuid } }),
          tx.dispatchJobOrder.findUnique({ where: { bookingUuid }, select: { state: true } }),
        ]);
        if (!current || current.state !== 'CONFIRMED' || current.driverId !== assignment.driverId || current.vehicleId !== assignment.vehicleId || order?.state !== 'ACTIVE') {
          throw new ConflictException({ code: 'ASSIGNMENT_CHANGED', message: 'The assignment changed. Refresh the job order before starting the trip.' });
        }
        const inspection = await tx.preTripInspection.findFirst({
          where: { id: inspectionId, bookingUuid, driverUserId: actor.userId, driverId: current.driverId!, vehicleId: current.vehicleId!, outcome: 'PASS' },
        });
        const latest = await tx.preTripInspection.findFirst({
          where: { bookingUuid, vehicleId: current.vehicleId! }, orderBy: { completedAt: 'desc' },
        });
        if (!inspection || inspection.id !== latest?.id) {
          throw new ConflictException({ code: 'PASSING_INSPECTION_REQUIRED', message: 'A latest passing inspection for the currently assigned vehicle is required.' });
        }
        if (await tx.preTripHoldReview.findFirst({ where: { bookingUuid, status: 'OPEN' } })) {
          throw new ConflictException({ code: 'TRIP_ON_HOLD', message: 'An Operations reviewer must clear the trip-readiness hold before departure.' });
        }
        if (await tx.postTripVehicleHold.findFirst({ where: { vehicleId: current.vehicleId!, status: 'OPEN' }, select: { id: true } })) {
          throw new ConflictException({ code: 'VEHICLE_ON_HOLD', message: 'This vehicle has an open post-trip hold. An Operations reviewer must clear it after a passing pre-trip inspection.' });
        }
        const trip = await tx.preTripStart.create({
          data: { id: randomUUID(), bookingUuid, inspectionId: inspection.id, driverUserId: actor.userId, driverId: current.driverId!, vehicleId: current.vehicleId!, startedAt: new Date() },
        });
        return { trip, duplicate: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2034')) {
        const existing = await this.prisma.preTripStart.findUnique({ where: { bookingUuid } });
        if (existing?.driverUserId === actor.userId && existing.inspectionId === inspectionId) return { trip: existing, duplicate: true };
        throw new ConflictException({ code: 'TRIP_START_CONFLICT', message: 'The trip could not be started because its assignment or readiness changed. Refresh and review the job order.' });
      }
      throw error;
    }
  }

  async review(bookingUuid: string) {
    assertUuid(bookingUuid, 'bookingUuid');
    const [assignment, inspections, holds, trip] = await Promise.all([
      this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid } }),
      this.prisma.preTripInspection.findMany({ where: { bookingUuid }, orderBy: { completedAt: 'desc' } }),
      this.prisma.preTripHoldReview.findMany({ where: { bookingUuid }, orderBy: { raisedAt: 'desc' } }),
      this.prisma.preTripStart.findUnique({ where: { bookingUuid } }),
    ]);
    const handoffs = await this.prisma.preTripVmmsOutbox.findMany({
      where: { inspectionId: { in: inspections.map((inspection) => inspection.id) } },
      select: {
        eventId: true, inspectionId: true, status: true, blockReason: true, attempts: true,
        lastStatusCode: true, lastError: true, deliveredAt: true, createdAt: true,
      },
    });
    const currentVehicleInspection = inspections.find((inspection) => inspection.vehicleId === assignment?.vehicleId);
    const hasOpenHold = holds.some((hold) => hold.status === 'OPEN');
    const readiness = hasOpenHold
      ? 'ON_HOLD'
      : trip
        ? 'TRIP_STARTED'
        : PRE_TRIP_CHECKLIST.status !== 'ACTIVE'
          ? 'CHECKLIST_INACTIVE'
          : currentVehicleInspection?.outcome === 'PASS'
            ? 'READY_FOR_START'
            : 'INSPECTION_REQUIRED';
    return {
      checklist: { status: PRE_TRIP_CHECKLIST.status, version: PRE_TRIP_CHECKLIST.version },
      checklistItems: PRE_TRIP_CHECKLIST.items,
      assignment: assignment ? { state: assignment.state, driverId: assignment.driverId, vehicleId: assignment.vehicleId } : null,
      readiness,
      inspections: inspections.map((inspection) => ({
        id: inspection.id, revision: inspection.revision, driverUserId: inspection.driverUserId, driverId: inspection.driverId,
        vehicleId: inspection.vehicleId, checklistVersion: inspection.checklistVersion, checklistSnapshot: inspection.checklistSnapshot,
        answers: inspection.answers,
        attested: inspection.attested, outcome: inspection.outcome, completedAt: inspection.completedAt,
        hold: holds.find((hold) => hold.failedInspectionId === inspection.id) ?? null,
        vmmsHandoff: handoffs.find((handoff) => handoff.inspectionId === inspection.id) ?? null,
      })),
      holds,
      trip,
    };
  }

  async requestCsFollowUp(bookingUuid: string, failedInspectionId: string, actor: Actor, input: unknown) {
    const body = requestBody(input, ['noReplacementAvailableConfirmed']);
    if (body.noReplacementAvailableConfirmed !== true) {
      throw new BadRequestException('Confirm that no suitable replacement vehicle is available for this service date');
    }
    assertUuid(bookingUuid, 'bookingUuid');
    assertUuid(failedInspectionId, 'failedInspectionId');
    if (!['ADMIN', 'OPERATIONS'].includes(actor.role)) throw new ForbiddenException('Operations authorization is required');

    try {
      await this.prisma.$transaction(async (tx) => {
        const [assignment, order, hold, failed] = await Promise.all([
          tx.dispatchAssignment.findUnique({ where: { bookingUuid } }),
          tx.dispatchJobOrder.findUnique({ where: { bookingUuid }, select: { state: true } }),
          tx.preTripHoldReview.findFirst({ where: { bookingUuid, failedInspectionId, status: 'OPEN' } }),
          tx.preTripInspection.findUnique({ where: { id: failedInspectionId } }),
        ]);
        if (!assignment || assignment.state !== 'CONFIRMED' || !assignment.vehicleId || order?.state !== 'ACTIVE') {
          throw new ConflictException('An active job order with a confirmed vehicle assignment is required');
        }
        if (!hold || !failed || failed.bookingUuid !== bookingUuid || failed.outcome !== 'FAIL') {
          throw new NotFoundException('Open pre-trip hold not found');
        }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw new ConflictException('The assignment or inspection changed during review. Refresh and retry.');
      }
      throw error;
    }
    const result = await this.bookings.markPreTripNeedsReschedule(bookingUuid, failedInspectionId, actor.userId);
    return { requested: true, bookingNo: result.bookingNo, status: result.status };
  }

  async clearHold(bookingUuid: string, failedInspectionId: string, actor: Actor, input: unknown) {
    const body = requestBody(input, ['passingInspectionId', 'reason']);
    const passingInspectionId = requiredString(body, 'passingInspectionId');
    const reasonInput = requiredString(body, 'reason');
    assertUuid(bookingUuid, 'bookingUuid');
    assertUuid(failedInspectionId, 'failedInspectionId');
    assertUuid(passingInspectionId, 'passingInspectionId');
    const reason = reasonInput.trim();
    if (!reason || reason.length > 1000) throw new BadRequestException('A hold-clear reason of 1 to 1000 characters is required');
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [current, order] = await Promise.all([
          tx.dispatchAssignment.findUnique({ where: { bookingUuid } }),
          tx.dispatchJobOrder.findUnique({ where: { bookingUuid }, select: { state: true } }),
        ]);
        if (!current || current.state !== 'CONFIRMED' || !current.vehicleId || order?.state !== 'ACTIVE') {
          throw new ConflictException('An active job order with a confirmed current vehicle assignment is required to clear the hold');
        }
        const [hold, failed, passing, latestCurrentVehicleInspection] = await Promise.all([
          tx.preTripHoldReview.findFirst({ where: { bookingUuid, failedInspectionId, status: 'OPEN' } }),
          tx.preTripInspection.findUnique({ where: { id: failedInspectionId } }),
          tx.preTripInspection.findFirst({ where: { id: passingInspectionId, bookingUuid, outcome: 'PASS', vehicleId: current.vehicleId } }),
          tx.preTripInspection.findFirst({ where: { bookingUuid, vehicleId: current.vehicleId }, orderBy: { completedAt: 'desc' } }),
        ]);
        if (!hold || !failed) throw new NotFoundException('Open pre-trip hold not found');
        if (!passing || passing.id !== latestCurrentVehicleInspection?.id || passing.completedAt <= failed.completedAt) {
          throw new ConflictException('The latest inspection for the currently assigned vehicle must be a pass completed after the failed inspection');
        }
        const laterFailure = await tx.preTripInspection.findFirst({
          where: { bookingUuid, vehicleId: current.vehicleId, outcome: 'FAIL', completedAt: { gt: passing.completedAt } },
          select: { id: true },
        });
        if (laterFailure) throw new ConflictException('The latest inspection for the currently assigned vehicle must pass');
        const result = await tx.preTripHoldReview.updateMany({
          where: { id: hold.id, status: 'OPEN' },
          data: { status: 'CLEARED', clearedBy: actor.userId, clearedAt: new Date(), clearReason: reason, passingInspectionId: passing.id },
        });
        if (result.count !== 1) throw new ConflictException('This trip hold was already cleared');
        return { cleared: true };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw new ConflictException('The assignment or inspection changed during review. Refresh and retry.');
      }
      throw error;
    }
  }

  private async assertAssignedDriver(bookingUuid: string, userId: string) {
    assertUuid(bookingUuid, 'bookingUuid');
    const member = await this.team.teamMember(userId);
    if (!member.driverId) throw new ForbiddenException('An active BMS driver account is required');
    const [assignment, order] = await Promise.all([
      this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid } }),
      this.prisma.dispatchJobOrder.findUnique({ where: { bookingUuid } }),
    ]);
    if (!assignment || assignment.state !== 'CONFIRMED' || assignment.driverId !== member.driverId) throw new ForbiddenException('Only the assigned driver can inspect or start this trip');
    if (!order || order.state !== 'ACTIVE') throw new ConflictException('This job order is not active');
    let booking;
    try {
      booking = (await this.bookings.list()).find((item) => item.id === bookingUuid);
    } catch {
      throw new ServiceUnavailableException('The current job-order status could not be verified. Try again when dispatch services are available.');
    }
    if (!booking || isCancelled(booking) || /^(completed|needs reschedule)$/i.test(String(booking.status ?? '').trim())) {
      throw new ConflictException('This job order is not eligible for trip start');
    }
    return assignment;
  }
}
