import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { BookingClient } from '../../booking-client.service';
import { queueNotifications, type NotificationInput } from '../../notifications/notification-outbox';
import { bodyHash } from '../vmms/vmms-events.service';
import type { ExpediteAnswerDto, RepairUpdateDto } from './vrms.dto';

type Route = 'repair-updates' | 'expedite-answers';
type Tx = Prisma.TransactionClient;

export const FINISHED = ['CLOSED', 'CANCELLED'];
/** With no expected return date, trips this many days ahead (today included) count as affected. */
export const UNKNOWN_RETURN_DAYS = 7;
const OPEN_ASSIGNMENTS = ['PENDING', 'CONFIRMED'];

export const manilaDate = (value = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
export const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The last service date a repair affects: the day the truck is expected back, or the fallback window. */
export const lastAffectedDate = (expectedReturnAt: Date | null, today: string) =>
  expectedReturnAt ? manilaDate(expectedReturnAt) : addDays(today, UNKNOWN_RETURN_DAYS - 1);

/** Spec bms/0066: true when a ticket the office was told about is now over. */
/** A finished ticket put back into an open status (VRMS spec 0033). */
export const reopened = (previousStatus: string | undefined, status: string) =>
  previousStatus !== undefined && FINISHED.includes(previousStatus) && !FINISHED.includes(status);

/** Spec bms/0068: a reopen gets its own notice keys; the first opening and the finishing keep theirs. */
export const affectedKey = (ticketId: string, bookingUuid: string, role: string, reopenedAtVersion?: number) =>
  `vrms.repair:${ticketId}:${bookingUuid}:${role}${reopenedAtVersion === undefined ? '' : `:reopened-v${reopenedAtVersion}`}`;
export const finishedKey = (ticketId: string, bookingUuid: string, role: string, version: number) =>
  `vrms.repair_finished:${ticketId}:${bookingUuid}:${role}:v${version}`;

export const justFinished = (previousStatus: string | undefined, status: string) =>
  previousStatus !== undefined && !FINISHED.includes(previousStatus) && FINISHED.includes(status);

/**
 * Spec bms/0066: the trips the finished ticket had been flagging (judged by its previous expected
 * date), except those another open ticket on the same truck still flags.
 */
export const tripsFreedByFinish = <T extends { serviceDate: string }>(
  trips: T[], previousExpected: Date | null, others: { expectedReturnAt: Date | null }[], today: string,
) => trips.filter((trip) => trip.serviceDate <= lastAffectedDate(previousExpected, today)
  && !others.some((other) => trip.serviceDate <= lastAffectedDate(other.expectedReturnAt, today)));

/** Spec bms/0066: CLOSED says the truck is back; CANCELLED only says it is no longer in repair. */
export const finishedWording = (status: string, ticketNumber: string, plate: string, serviceDate: string) =>
  status === 'CLOSED'
    ? { title: `Repair finished: ${ticketNumber}`, message: `${serviceDate} \u2014 truck ${plate} is back. The repair finished.` }
    : { title: `Repair cancelled: ${ticketNumber}`, message: `${serviceDate} \u2014 truck ${plate} is no longer in repair. The repair was cancelled.` };
/**
 * Spec bms/0057: routes 9, 10 and 12, and what the office reads about repairs. BMS never writes
 * truck status: availability still comes from VMMMS only.
 */
@Injectable()
export class VrmsRepairsService {
  constructor(private readonly prisma: PrismaService, private readonly bookings: BookingClient) {}

  /** Route 9: the truck's trips from today. No client name, address or rate. */
  async schedule(vehicleId: string, rawDays: string | undefined, range?: { from: string; to: string }) {
    const days = rawDays === undefined ? 14 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > 31) throw new BadRequestException('days must be 1 to 31');
    const today = manilaDate();
    const assignments = await this.prisma.dispatchAssignment.findMany({
      where: { vehicleId, state: { in: OPEN_ASSIGNMENTS },
        serviceDate: range ? { gte: range.from > today ? range.from : today, lte: range.to } : { gte: today, lte: addDays(today, days - 1) } },
      orderBy: [{ serviceDate: 'asc' }, { dispatchTime: 'asc' }],
      select: { bookingUuid: true, serviceDate: true, dispatchTime: true, state: true },
    });
    const { numbers, jobOrders } = await this.names(assignments.map((item) => item.bookingUuid));
    return {
      items: assignments.flatMap((item) => {
        const bookingNumber = numbers.get(item.bookingUuid);
        if (!bookingNumber) return [];
        return [{
          bookingNumber,
          jobOrderNumber: jobOrders.get(item.bookingUuid) ?? null,
          serviceDate: item.serviceDate,
          dispatchTime: /^\d{2}:\d{2}$/.test(item.dispatchTime ?? '') ? item.dispatchTime : null,
          status: item.state,
        }];
      }),
    };
  }

  /** Route 10: keeps the ticket's newest state, fills the truck's status details and tells the office. */
  async repairUpdate(dto: RepairUpdateDto) {
    const hash = bodyHash([dto.eventId, dto.eventVersion, dto.vmmsVehicleId, dto.vehiclePlate, dto.repairTicketId,
      dto.repairTicketNumber, dto.repairStatus, dto.repairStatusLabel, dto.reason, dto.expectedReturnAt, dto.changeReason, dto.occurredAt]);
    return this.once('repair-updates', dto.eventId, hash, async (tx) => {
      const expected = dto.expectedReturnAt ? new Date(dto.expectedReturnAt) : null;
      const previous = await tx.vrmsRepair.findUnique({ where: { repairTicketId: dto.repairTicketId } });
      // One statement, so a late, older update can't undo a newer one
      const changed = await tx.$executeRaw`
        INSERT INTO "vrms_repairs" ("repair_ticket_id", "repair_ticket_number", "vehicle_id", "plate_number", "repair_status",
          "repair_status_label", "reason", "expected_return_at", "change_reason", "event_version", "occurred_at", "updated_at")
        VALUES (${dto.repairTicketId}::uuid, ${dto.repairTicketNumber}, ${dto.vmmsVehicleId}::uuid, ${dto.vehiclePlate}, ${dto.repairStatus},
          ${dto.repairStatusLabel}, ${dto.reason}, ${expected}, ${dto.changeReason}, ${dto.eventVersion}, ${new Date(dto.occurredAt)}, now())
        ON CONFLICT ("repair_ticket_id") DO UPDATE SET
          "repair_ticket_number" = EXCLUDED."repair_ticket_number", "vehicle_id" = EXCLUDED."vehicle_id",
          "plate_number" = EXCLUDED."plate_number", "repair_status" = EXCLUDED."repair_status",
          "repair_status_label" = EXCLUDED."repair_status_label", "reason" = EXCLUDED."reason",
          "expected_return_at" = EXCLUDED."expected_return_at", "change_reason" = EXCLUDED."change_reason",
          "event_version" = EXCLUDED."event_version", "occurred_at" = EXCLUDED."occurred_at", "updated_at" = now()
        WHERE "vrms_repairs"."event_version" < EXCLUDED."event_version"`;
      if (!changed) return;
      await this.writeProfile(tx, dto.vmmsVehicleId);
      if (!FINISHED.includes(dto.repairStatus)) await this.notifyAffected(tx, dto, expected, reopened(previous?.repairStatus, dto.repairStatus));
      if (previous && justFinished(previous.repairStatus, dto.repairStatus)) await this.notifyFinished(tx, dto, previous.expectedReturnAt);
    });
  }

  /** Route 12: stores VRMS's answer on our request and tells Operations. */
  async expediteAnswer(dto: ExpediteAnswerDto) {
    const hash = bodyHash([dto.eventId, dto.requestId, dto.repairTicketNumber, dto.decision, dto.reason, dto.priority,
      dto.expectedReturnAt, dto.occurredAt]);
    return this.once('expedite-answers', dto.eventId, hash, async (tx) => {
      const request = await tx.vrmsExpediteRequest.findUnique({ where: { requestId: dto.requestId } });
      if (!request) {
        throw new NotFoundException({ statusCode: 404, code: 'EXPEDITE_REQUEST_NOT_FOUND', message: 'BMS has no such expedite request' });
      }
      await tx.vrmsExpediteRequest.update({ where: { requestId: dto.requestId }, data: {
        // An answer proves VRMS has the request, even if our send timed out
        sendStatus: 'SENT', lockedUntil: null, lastError: null,
        repairTicketNumber: dto.repairTicketNumber, decision: dto.decision, decisionReason: dto.reason, priority: dto.priority,
        expectedReturnAt: dto.expectedReturnAt ? new Date(dto.expectedReturnAt) : null, decidedAt: new Date(dto.occurredAt),
      } });
      const accepted = dto.decision === 'ACCEPTED';
      await queueNotifications(tx, [{
        dedupeKey: `vrms.expedite:${dto.requestId}`,
        role: 'OPERATIONS',
        kind: 'vrms.expedite_answered',
        title: accepted ? 'Repair expedite accepted' : 'Repair expedite declined',
        message: `${request.jobOrderNumber} · ${dto.repairTicketNumber}`
          + (accepted && dto.expectedReturnAt ? ` — expected back ${manilaDate(new Date(dto.expectedReturnAt))}` : '')
          + (!accepted && dto.reason ? ` — ${dto.reason}` : ''),
        href: '/operations/scheduling',
        bookingUuid: request.bookingUuid,
      }]);
    });
  }

  /** The trips each open repair affects, worked out on every read so it is never out of date. */
  async affected() {
    const repairs = await this.prisma.vrmsRepair.findMany({ where: { repairStatus: { notIn: FINISHED } } });
    if (!repairs.length) return { items: [] };
    const today = manilaDate();
    const assignments = await this.prisma.dispatchAssignment.findMany({
      where: { vehicleId: { in: repairs.map((repair) => repair.vehicleId) }, state: { in: OPEN_ASSIGNMENTS }, serviceDate: { gte: today } },
      orderBy: [{ serviceDate: 'asc' }, { dispatchTime: 'asc' }],
      select: { bookingUuid: true, vehicleId: true, serviceDate: true },
    });
    const hits = assignments.flatMap((assignment) => repairs
      .filter((repair) => repair.vehicleId === assignment.vehicleId && assignment.serviceDate <= lastAffectedDate(repair.expectedReturnAt, today))
      .map((repair) => ({ assignment, repair })));
    const { numbers, jobOrders } = await this.names(hits.map((hit) => hit.assignment.bookingUuid));
    return {
      items: hits.map(({ assignment, repair }) => ({
        bookingUuid: assignment.bookingUuid,
        bookingNumber: numbers.get(assignment.bookingUuid) ?? null,
        jobOrderNumber: jobOrders.get(assignment.bookingUuid) ?? null,
        serviceDate: assignment.serviceDate,
        vehicleId: repair.vehicleId,
        plateNumber: repair.plateNumber,
        repairTicketNumber: repair.repairTicketNumber,
        repairStatusLabel: repair.repairStatusLabel,
        expectedReturnAt: repair.expectedReturnAt,
        label: `Affected by repair ${repair.repairTicketNumber}`,
      })),
    };
  }

  private async names(bookingUuids: string[]) {
    if (!bookingUuids.length) return { numbers: new Map<string, string>(), jobOrders: new Map<string, string>() };
    const [summaries, orders] = await Promise.all([
      this.bookings.summaries(bookingUuids),
      this.prisma.dispatchJobOrder.findMany({ where: { bookingUuid: { in: bookingUuids } }, select: { bookingUuid: true, jobOrderNo: true } }),
    ]);
    return {
      numbers: new Map(summaries.map((item) => [item.id, item.bookingNo || item.bookingId])),
      jobOrders: new Map(orders.map((item) => [item.bookingUuid, item.jobOrderNo])),
    };
  }

  /**
   * The truck's status details follow its newest open repair, and are cleared when none is open.
   * Read from the copy, not the message: VRMS can open a new ticket before it closes the old one.
   */
  private async writeProfile(tx: Tx, vehicleId: string) {
    const open = await tx.vrmsRepair.findFirst({
      where: { vehicleId, repairStatus: { notIn: FINISHED } },
      orderBy: { occurredAt: 'desc' },
    });
    const data = {
      statusReason: open?.reason ?? null,
      expectedBackAt: open?.expectedReturnAt ?? null,
      statusRemarks: open ? `${open.repairTicketNumber}: ${open.repairStatusLabel} (${open.changeReason})` : null,
    };
    await tx.vehicleDispatchProfile.upsert({ where: { vehicleId }, create: { vehicleId, ...data }, update: data });
  }

  /** Once per ticket and booking (again after a reopen): Operations and Customer Support hear which trips are affected. */
  private async notifyAffected(tx: Tx, dto: RepairUpdateDto, expected: Date | null, isReopen: boolean) {
    const today = manilaDate();
    const assignments = await tx.dispatchAssignment.findMany({
      where: { vehicleId: dto.vmmsVehicleId, state: { in: OPEN_ASSIGNMENTS }, serviceDate: { gte: today, lte: lastAffectedDate(expected, today) } },
      select: { bookingUuid: true, serviceDate: true },
    });
    const notices: NotificationInput[] = assignments.flatMap((assignment) =>
      (['OPERATIONS', 'CUSTOMER_SUPPORT'] as const).map((role) => ({
        dedupeKey: affectedKey(dto.repairTicketId, assignment.bookingUuid, role, isReopen ? dto.eventVersion : undefined),
        role,
        kind: 'vrms.trip_affected',
        title: `Affected by repair ${dto.repairTicketNumber}`,
        message: `${assignment.serviceDate} — truck ${dto.vehiclePlate} is in repair (${dto.repairStatusLabel}).`,
        href: role === 'OPERATIONS' ? '/operations/scheduling' : '/cs/bookings',
        bookingUuid: assignment.bookingUuid,
      })));
    await queueNotifications(tx, notices);
  }

  /** Spec bms/0066: once per ticket and booking, the office hears the trips it was told about are clear. */
  private async notifyFinished(tx: Tx, dto: RepairUpdateDto, previousExpected: Date | null) {
    const today = manilaDate();
    const [trips, others] = await Promise.all([
      tx.dispatchAssignment.findMany({
        where: { vehicleId: dto.vmmsVehicleId, state: { in: OPEN_ASSIGNMENTS }, serviceDate: { gte: today, lte: lastAffectedDate(previousExpected, today) } },
        select: { bookingUuid: true, serviceDate: true },
      }),
      tx.vrmsRepair.findMany({
        where: { vehicleId: dto.vmmsVehicleId, repairStatus: { notIn: FINISHED }, repairTicketId: { not: dto.repairTicketId } },
        select: { expectedReturnAt: true },
      }),
    ]);
    const notices: NotificationInput[] = tripsFreedByFinish(trips, previousExpected, others, today).flatMap((trip) => {
      const { title, message } = finishedWording(dto.repairStatus, dto.repairTicketNumber, dto.vehiclePlate, trip.serviceDate);
      return (['OPERATIONS', 'CUSTOMER_SUPPORT'] as const).map((role) => ({
        dedupeKey: finishedKey(dto.repairTicketId, trip.bookingUuid, role, dto.eventVersion),
        role,
        kind: 'vrms.repair_finished',
        title,
        message,
        href: role === 'OPERATIONS' ? '/operations/scheduling' : '/cs/bookings',
        bookingUuid: trip.bookingUuid,
      }));
    });
    await queueNotifications(tx, notices);
  }
  /** Runs `apply` once per eventId. The same id with another body or route answers 409. */
  private async once(route: Route, eventId: string, hash: string, apply: (tx: Tx) => Promise<void>) {
    const repeat = async () => {
      const receipt = await this.prisma.vrmsEventReceipt.findUnique({ where: { eventId } });
      if (!receipt) return null;
      if (receipt.route !== route || receipt.bodyHash !== hash) {
        throw new ConflictException({ statusCode: 409, code: 'EVENT_ID_REUSED', message: 'This eventId was already used with a different body' });
      }
      return { eventId, duplicate: true };
    };
    const seen = await repeat();
    if (seen) return seen;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.vrmsEventReceipt.create({ data: { eventId, route, bodyHash: hash } });
        await apply(tx);
      });
      return { eventId, duplicate: false };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const raced = await repeat();
        if (raced) return raced;
      }
      throw error;
    }
  }
}
