import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { bookingPage, type BookingPageQuery } from './booking-page';
import { bookingArchivePage, type BookingArchivePageQuery } from './booking-archive-page';
import { PrismaService } from '../prisma.service';
import { CustomerNotificationService, type AssignedTeam } from './customer-notification.service';
import { CreateBookingDto, UpdateBookingDto } from './booking.dto';
import { nextBookingNumber } from './booking-number';
import { bookingDashboard, searchBookings } from './booking-dashboard';
import { NotificationsService } from '../notifications/notifications.service';
import { cancelledNotices, duplicateNotices, newBookingNotices, rescheduledNotices } from '../notifications/booking-notices';
import { duplicatesById, isDuplicate, pairKey } from './duplicates';
import { duplicateCandidates, findDuplicates } from './duplicate-queries';

function calendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Details CS can change directly. The date goes through a reschedule request, which
// still needs Admin approval, and the amount stays out of the edit form.
const DIRECT_EDIT_FIELDS = [
  'client', 'fullName', 'service', 'preferredTime', 'address', 'pickupAddress', 'deliveryAddress',
  'contact', 'email', 'itemDetails', 'specialInstructions', 'permitRequired', 'notes', 'discrepancyNote', 'flagged',
] as const;
const ASSIGNED_JOB_FIELDS = ['service', 'preferredTime', 'address', 'pickupAddress', 'deliveryAddress'];

const toCents = (value: unknown) => Math.round(Number(value) * 100);

/**
 * Validates a downpayment against the booking amount. Returns the value to store (null clears it),
 * or undefined when the input does not change the stored downpayment.
 */
function parseDownpayment(raw: unknown, existing: { amount: Prisma.Decimal | null; downpayment: Prisma.Decimal | null }) {
  if (raw === undefined) return undefined;
  const text = raw === null ? '' : String(raw).trim();
  if (text && !/^\d{1,8}(?:\.\d{1,2})?$/.test(text)) throw new BadRequestException('Downpayment must be a peso amount with up to 2 decimals');
  const next = text && toCents(text) > 0 ? text : null;
  if (next !== null && existing.amount !== null && toCents(next) > toCents(existing.amount)) {
    throw new BadRequestException('Downpayment cannot exceed the booking amount');
  }
  const current = existing.downpayment === null ? null : toCents(existing.downpayment);
  if ((next === null ? null : toCents(next)) === current) return undefined;
  return next;
}

/** The truck and crew Dispatch sends with ConfirmAssignment, kept only if it is plain, short text. */
export function assignedTeam(value: unknown): AssignedTeam | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = (item: unknown) => (typeof item === 'string' && item.trim() ? item.trim().slice(0, 120) : undefined);
  const helperNames = Array.isArray(raw.helperNames) ? raw.helperNames.map(text).filter((name): name is string => Boolean(name)).slice(0, 10) : [];
  const team = { truck: text(raw.truck), driverName: text(raw.driverName), helperNames, dispatchTime: text(raw.dispatchTime) };
  return team.truck || team.driverName || helperNames.length ? team : undefined;
}

function uuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

@Injectable()
export class BookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customerNotifications: CustomerNotificationService,
    private readonly notifications: NotificationsService,
  ) {}

  list() { return this.prisma.booking.findMany({ orderBy: { createdAt: 'desc' } }); }

  listActive() { return this.prisma.booking.findMany({ where: { archivedAt: null }, orderBy: { createdAt: 'desc' } }); }

  /** Spec bms/0041: one page of the Bookings lists. */
  page(query: BookingPageQuery) { return bookingPage(this.prisma, query); }

  /** Spec bms/0080: searchable archive history, visible to Admin and Customer Service. */
  archivePage(query: BookingArchivePageQuery) { return bookingArchivePage(this.prisma, query); }

  /** Spec bms/0080: only the internal completion-service job may archive completed bookings. */
  async archiveCompleted(input: unknown) {
    if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
      throw new BadRequestException('bookings must contain 1 to 100 items');
    }
    const itemsById = new Map<string, { id: string; businessDate: string }>();
    for (const item of input) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BadRequestException('Each booking must include an id and businessDate');
      const { id, businessDate } = item as Record<string, unknown>;
      if (typeof id !== 'string' || !uuid(id) || typeof businessDate !== 'string' || !calendarDate(businessDate)) {
        throw new BadRequestException('Each booking must include a valid id and YYYY-MM-DD businessDate');
      }
      const previous = itemsById.get(id);
      if (previous && previous.businessDate !== businessDate) throw new BadRequestException('A booking cannot be archived for multiple business dates');
      itemsById.set(id, { id, businessDate });
    }
    const items = [...itemsById.values()];

    return this.prisma.$transaction(async (tx) => {
      const ids = items.map((item) => item.id);
      const bookings = await tx.booking.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true, date: true, archivedAt: true, archiveBusinessDate: true },
      });
      const byId = new Map(bookings.map((booking) => [booking.id, booking]));
      const archived: string[] = [];
      const alreadyArchived: string[] = [];
      const now = new Date();

      for (const item of items) {
        const booking = byId.get(item.id);
        if (!booking) throw new BadRequestException(`Booking ${item.id} was not found`);
        if (booking.archivedAt) {
          if (booking.archiveBusinessDate !== item.businessDate) {
            throw new BadRequestException(`Booking ${item.id} is already archived for another business date`);
          }
          alreadyArchived.push(item.id);
          continue;
        }
        if (booking.status !== 'Completed' || booking.date.slice(0, 10) !== item.businessDate) {
          throw new BadRequestException(`Booking ${item.id} is not completed for ${item.businessDate}`);
        }
        const result = await tx.booking.updateMany({
          where: { id: item.id, status: 'Completed', date: { startsWith: item.businessDate }, archivedAt: null },
          data: { archivedAt: now, archiveBusinessDate: item.businessDate, archivedBy: 'SYSTEM' },
        });
        if (result.count !== 1) throw new BadRequestException(`Booking ${item.id} changed during archiving`);
        archived.push(item.id);
      }

      return { archived, alreadyArchived };
    });
  }

  /** Spec bms/0037: bookings changed since an ISO time, for the analytics projection's 10-second runs. */
  changedSince(since: unknown) {
    const from = typeof since === 'string' ? new Date(since) : new Date(NaN);
    if (Number.isNaN(from.getTime())) throw new BadRequestException('since must be an ISO date and time');
    return this.prisma.booking.findMany({ where: { updatedAt: { gte: from } }, orderBy: { createdAt: 'desc' } });
  }

  /** Spec bms/0033: the Admin and CS dashboards' booking figures, counted in the database. */
  dashboard() { return bookingDashboard(this.prisma); }

  /** Spec bms/0033: bookings by status within a date range, for another BMS service. */
  search(input: { statuses?: unknown; dateFrom?: unknown; dateTo?: unknown; newestFirst?: unknown }) { return searchBookings(this.prisma, input); }

  /** Only the bookings another BMS service shows (spec bms/0032), never the whole table. */
  byIds(ids: unknown) {
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && uuid(id))) {
      throw new BadRequestException('ids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return Promise.resolve([]);
    return this.prisma.booking.findMany({ where: { id: { in: [...new Set(ids as string[])] } } });
  }

  async truckRates(locationCode: string, truckTypeId: string) {
    const rows = await this.prisma.truckRate.findMany({
      where: { locationCode, truckTypeId, isActive: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      truckTypeId: row.truckTypeId,
      locationCode: row.locationCode,
      name: row.name,
      dimensions: row.dimensions,
      inclusions: row.inclusions,
      rate: Number(row.rate6hr),
      imageUrl: row.imageUrl,
      isActive: row.isActive,
    }));
  }

  /**
   * Spec bms/0038: the few fields the post-service list filters and sorts on, for up to 1000
   * bookings, newest first (the order of the full list).
   */
  summaries(ids: unknown) {
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && uuid(id))) {
      throw new BadRequestException('ids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return Promise.resolve([]);
    return this.prisma.booking.findMany({
      where: { id: { in: [...new Set(ids as string[])] } },
      select: { id: true, bookingId: true, bookingNo: true, client: true, date: true, status: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Spec bms/0039: the add-ons a record can have, at their current prices, for completion to price them. */
  async protectiveMaterials() {
    const rows = await this.prisma.protectiveMaterial.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
    return rows.map((row) => ({ name: row.name, price: Number(row.price) }));
  }

  /** Spec bms/0038: one booking by its alias (bookingId, unique), so other services needn't read every booking to find it. */
  async byAlias(bookingId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { bookingId } });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  async get(id: string) {
    if (!uuid(id)) throw new BadRequestException('Invalid booking ID');
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  /** Internal Flow A synchronization; emails the customer only when notify is true (default: no email). */
  async markNeedsReschedule(ids: unknown, causes?: unknown, notify = false) {
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && uuid(id))) {
      throw new BadRequestException('ids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return { updated: 0 };
    const unique = [...new Set(ids as string[])];
    const eligible = { id: { in: unique }, status: { in: ['Assigned', 'Confirmed', 'Scheduled'] } };
    // Only the bookings flagged by this call; one already flagged is not in this list, so it is never emailed twice
    const flipping = (await this.prisma.booking.findMany({ where: eligible, select: { id: true } })).map((item) => item.id);
    const result = await this.prisma.booking.updateMany({ where: { ...eligible, id: { in: flipping } }, data: { status: 'Needs Reschedule', version: { increment: 1 } } });
    // Spec bms/0072: flagging alone never emails; the customer hears only when the date changes (reschedule flow)
    if (result.count && notify) await this.emailFlagged(flipping, causes);
    return { updated: result.count };
  }

  /** Flow F Operations handoff; flags the booking and notifies CS without emailing the customer. */
  async markPreTripNeedsReschedule(bookingId: unknown, failedInspectionId: unknown, actorId: unknown) {
    if (typeof bookingId !== 'string' || !uuid(bookingId)) throw new BadRequestException('bookingId must be a UUID');
    if (typeof failedInspectionId !== 'string' || !uuid(failedInspectionId)) throw new BadRequestException('failedInspectionId must be a UUID');
    if (typeof actorId !== 'string' || !uuid(actorId)) throw new BadRequestException('actorId must be a UUID');

    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException('Booking not found');

      const alreadyFlagged = booking.status === 'Needs Reschedule';
      const approvalFlagNeeded = booking.rescheduleApprovalRequired !== true;
      if (!alreadyFlagged && !['Assigned', 'Confirmed', 'Scheduled'].includes(booking.status)) {
        throw new ConflictException('Booking cannot be marked Needs Reschedule from its current status');
      }
      if (!alreadyFlagged || approvalFlagNeeded) {
        const updated = await tx.booking.updateMany({
          where: { id: bookingId, status: booking.status, version: booking.version },
          data: { status: 'Needs Reschedule', rescheduleApprovalRequired: true, version: { increment: 1 } },
        });
        if (!updated.count) throw new ConflictException('Booking changed before it could be marked Needs Reschedule');
      }

      const hrefParams = new URLSearchParams({
        status: 'Needs Reschedule',
        rescheduleBookingNo: booking.bookingNo,
      });
      const notice = {
        dedupeKey: `pre-trip-cs-follow-up:${failedInspectionId}`,
        role: 'CUSTOMER_SUPPORT' as const,
        actorId,
        kind: 'booking.pre_trip.needs_reschedule',
        title: 'Vehicle defect: Admin reschedule approval needed',
        message: `${booking.bookingNo} · ${booking.client} has an open pre-trip defect hold. Operations confirmed no replacement vehicle is available; Customer Service must submit a reschedule request for Admin approval.`,
        href: `/cs/bookings?${hrefParams.toString()}`,
        bookingUuid: bookingId,
      };
      const existingNotice = await tx.notification.findUnique({
        where: { dedupeKey: notice.dedupeKey },
        select: { id: true, kind: true, href: true },
      });
      if (!existingNotice) {
        await this.notifications.add(tx, [notice]);
      } else {
        const linkChanged = existingNotice.href !== notice.href || existingNotice.kind !== notice.kind;
        await tx.notification.update({
          where: { id: existingNotice.id },
          data: {
            recipientRole: 'CUSTOMER_SUPPORT',
            recipientUserId: null,
            actorId,
            kind: notice.kind,
            title: notice.title,
            message: notice.message,
            href: notice.href,
            bookingUuid: bookingId,
            ...(linkChanged ? { createdAt: new Date() } : {}),
          },
        });
        if (linkChanged) {
          await tx.notificationRead.deleteMany({ where: { notificationId: existingNotice.id } });
        }
      }

      return { updated: !alreadyFlagged || approvalFlagNeeded, bookingNo: booking.bookingNo, status: 'Needs Reschedule' };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Spec bms/0067: tells each customer once. A failed email never undoes the flag. */
  private async emailFlagged(ids: string[], causes: unknown) {
    const reasons = causes && typeof causes === 'object' && !Array.isArray(causes) ? causes as Record<string, unknown> : {};
    const flagged = await this.prisma.booking.findMany({ where: { id: { in: ids }, status: 'Needs Reschedule' } });
    for (const booking of flagged) {
      try {
        const cause = reasons[booking.id];
        await this.customerNotifications.sendNeedsReschedule(booking, typeof cause === 'string' ? cause : null);
      } catch { /* the customer email queue retries; the flag stays */ }
    }
  }

  private async createRecord(tx: Prisma.TransactionClient, input: CreateBookingDto, status: string) {
    const now = new Date();
    return tx.booking.create({ data: {
      bookingId: `WL-${randomUUID()}`,
      bookingNo: await nextBookingNumber(tx, now),
      client: input.client.trim(),
      fullName: input.fullName ?? input.client.trim(),
      service: input.service.trim(),
      amount: input.amount,
      totalAmount: input.totalAmount,
      requestedPaymentMethod: input.paymentMethod,
      date: input.date,
      serviceType: input.serviceType,
      deliveryCategory: input.deliveryCategory,
      selectedTruck: input.selectedTruck ? input.selectedTruck as unknown as Prisma.InputJsonValue : Prisma.JsonNull,
      preferredTime: input.preferredTime,
      pickupAddress: input.pickupAddress,
      deliveryAddress: input.deliveryAddress,
      pickupLandmark: input.pickupLandmark,
      deliveryLandmark: input.deliveryLandmark,
      address: input.address ?? input.deliveryAddress,
      deliveryLocation: input.deliveryLocation,
      contact: input.contact,
      email: input.email,
      notes: input.notes,
      itemDetails: input.itemDetails,
      specialInstructions: input.specialInstructions,
      estimatedItems: input.estimatedItems,
      servicesAvailed: input.servicesAvailed ?? [],
      protectiveMaterials: input.protectiveMaterials ?? [],
      additionalServicesAvailed: (input.additionalServicesAvailed ?? []).map(({ name, price, cashCharge }) => ({ name, price, ...(cashCharge ? { cashCharge } : {}) })),
      hasInsurance: input.hasInsurance ?? false,
      permitRequired: input.permitRequired ?? false,
      status,
    } });
  }

  async create(input: CreateBookingDto, actor: string) {
    if (!calendarDate(input.date)) throw new BadRequestException('date must be YYYY-MM-DD');
    const booking = await this.prisma.$transaction(async (tx) => {
      const booking = await this.createRecord(tx, input, 'For Plotting');
      await tx.approvalAuditEvent.create({ data: {
        itemType: 'booking', itemId: booking.id, actorId: actor, action: 'created',
      } });
      await this.notifications.add(tx, newBookingNotices(booking, actor, false));
      await this.notifications.add(tx, duplicateNotices(booking, await findDuplicates(tx, booking)));
      return booking;
    });
    await this.customerNotifications.sendTrackingLink(booking);
    return booking;
  }

  /** Spec bms/0071: each open booking's possible duplicates. */
  async duplicates() {
    const [bookings, dismissed] = await Promise.all([
      this.prisma.booking.findMany(duplicateCandidates()),
      this.prisma.bookingDuplicateDismissal.findMany(),
    ]);
    return { items: duplicatesById(bookings, new Set(dismissed.map((pair) => `${pair.bookingA}:${pair.bookingB}`))) };
  }

  async dismissDuplicate(id: string, otherId: unknown, actor: string) {
    if (!uuid(id) || typeof otherId !== 'string' || !uuid(otherId)) throw new BadRequestException('Invalid booking ID');
    const pair = await this.prisma.booking.findMany({ where: { id: { in: [id, otherId] } } });
    if (pair.length !== 2 || !isDuplicate(pair[0], pair[1])) throw new ConflictException('These bookings are no longer flagged; refresh the page');
    const [bookingA, bookingB] = pairKey(id, otherId);
    await this.prisma.bookingDuplicateDismissal.upsert({
      where: { bookingA_bookingB: { bookingA, bookingB } },
      create: { bookingA, bookingB, dismissedBy: actor }, update: {},
    });
    return { dismissed: true };
  }

  async hasPendingChange(id: string) {
    if (!uuid(id)) throw new BadRequestException('Invalid booking ID');
    const pending = await this.prisma.bookingChangeRequest.findFirst({ where: { bookingUuid: id, status: 'Pending' }, select: { id: true } });
    return { pending: Boolean(pending) };
  }

  private async assertNotDistributed(id: string) {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
    if (!key || key.length < 32) throw new ConflictException('Dispatch state cannot be checked; update was not applied');
    let response: Response;
    try { response = await fetch(new URL(`/internal/dispatch/booking-state/${id}`, root), { headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(5000) }); }
    catch { throw new ConflictException('Dispatch service is unavailable; update was not applied'); }
    if (response.status === 404) return;
    if (!response.ok) throw new ConflictException('Dispatch state cannot be checked; update was not applied');
    if ((await response.json() as { distributed?: boolean }).distributed) throw new ConflictException('A distributed trip cannot be changed');
  }

  async updateDetails(id: string, input: Record<string, unknown>, actor: string) {
    const existing = await this.get(id);
    if (!['For Verification', 'For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule'].includes(existing.status)) {
      throw new ConflictException('This booking cannot be changed in its current status');
    }
    const raw = input.changes && typeof input.changes === 'object' && !Array.isArray(input.changes) ? input.changes as Record<string, unknown> : {};
    if (raw.date !== undefined) throw new BadRequestException('Use a reschedule request to change the booking date');
    if (raw.amount !== undefined) throw new BadRequestException('The booking amount cannot be changed here');
    const existingValues = existing as unknown as Record<string, unknown>;
    const changes: Record<string, unknown> = Object.fromEntries(DIRECT_EDIT_FIELDS.filter((field) => raw[field] !== undefined && raw[field] !== existingValues[field]).map((field) => [field, raw[field]]));
    const downpayment = parseDownpayment(raw.downpayment, existing);
    if (downpayment !== undefined) changes.downpayment = downpayment;
    if (!Object.keys(changes).length) throw new BadRequestException('Include at least one changed booking field');
    if ((await this.hasPendingChange(id)).pending) throw new ConflictException('This booking has a pending reschedule or cancellation request');
    // A downpayment does not touch the job order, so it can still be recorded after the trip is distributed.
    if (Object.keys(changes).some((field) => field !== 'downpayment')) await this.assertNotDistributed(id);
    const needsUpdate = existing.status === 'Assigned' && ASSIGNED_JOB_FIELDS.some((field) => changes[field] !== undefined);
    const saved = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.booking.updateMany({
        where: { id, version: existing.version },
        data: { ...changes, version: { increment: 1 } } as Prisma.BookingUpdateManyMutationInput,
      });
      if (updated.count !== 1) throw new ConflictException('Booking changed while this update was being applied');
      await tx.approvalAuditEvent.create({ data: {
        itemType: 'booking', itemId: id, actorId: actor, action: 'updated', reason: JSON.stringify(changes).slice(0, 500),
      } });
      const booking = await tx.booking.findUniqueOrThrow({ where: { id } });
      if (needsUpdate) await tx.approvalOutbox.create({ data: {
        eventType: 'BOOKING_EDIT_APPROVED', aggregateId: id,
        payload: { bookingUuid: id, bookingNo: booking.bookingNo, type: 'edit', requestedBy: actor, decidedBy: actor, reason: 'Customer Service update', needsUpdate: true } as Prisma.InputJsonValue,
      } });
      return booking;
    });
    await this.customerNotifications.sendBookingUpdate({ ...saved, email: existing.email }, 'edited');
    return saved;
  }

  async update(id: string, input: UpdateBookingDto, actor: string) {
    const existing = await this.get(id);
    if (input.expectedVersion !== existing.version) throw new ConflictException('Booking version changed; reload and retry');
    if (input.date !== undefined && !calendarDate(input.date)) throw new BadRequestException('date must be YYYY-MM-DD');
    if (input.status !== undefined && !['For Plotting', 'Rescheduled', 'Cancelled'].includes(input.status)) {
      throw new BadRequestException('This status is owned by another BMS workflow');
    }
    if (['Cancelled', 'Completed'].includes(existing.status)) throw new ConflictException('Completed or cancelled bookings cannot be changed');
    const material = (input.service !== undefined && input.service !== existing.service) ||
      (input.date !== undefined && input.date !== existing.date) ||
      (input.address !== undefined && input.address !== existing.address) ||
      (input.pickupAddress !== undefined && input.pickupAddress !== existing.pickupAddress) ||
      (input.deliveryAddress !== undefined && input.deliveryAddress !== existing.deliveryAddress) ||
      (input.permitRequired !== undefined && input.permitRequired !== existing.permitRequired) ||
      (input.status !== undefined && input.status !== existing.status);
    if (material && existing.status === 'Assigned') {
      const key = process.env.BMS_INTERNAL_SERVICE_KEY;
      const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
      if (!key || key.length < 32) throw new ConflictException('Dispatch state cannot be checked; update was not applied');
      let response: Response;
      try { response = await fetch(new URL(`/internal/dispatch/booking-state/${id}`, root), { headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(5000) }); }
      catch { throw new ConflictException('Dispatch service is unavailable; update was not applied'); }
      if (!response.ok) throw new ConflictException('Dispatch state cannot be checked; update was not applied');
      if ((await response.json() as { distributed?: boolean }).distributed) throw new ConflictException('A distributed trip cannot be changed');
    }
    const data: Prisma.BookingUpdateManyMutationInput = { version: { increment: 1 } };
    for (const key of ['client', 'fullName', 'service', 'date', 'address', 'pickupAddress', 'deliveryAddress', 'contact', 'email', 'notes', 'itemDetails', 'specialInstructions', 'discrepancyNote', 'flagged'] as const) {
      if (input[key] !== undefined) (data as Record<string, unknown>)[key] = input[key];
    }
    if (input.permitRequired !== undefined) data.permitRequired = input.permitRequired;
    const downpayment = parseDownpayment(input.downpayment, existing);
    if (downpayment !== undefined) data.downpayment = downpayment;
    if (input.status !== undefined) data.status = input.status;
    else if (material && (existing.status !== 'Assigned' || input.date !== undefined)) data.status = 'Rescheduled';
    const updatedBooking = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.booking.updateMany({
        where: { id, version: input.expectedVersion },
        data,
      });
      if (updated.count !== 1) throw new ConflictException('Booking changed while this update was being applied');
      const saved = await tx.booking.findUniqueOrThrow({ where: { id } });
      await tx.approvalAuditEvent.create({ data: {
        itemType: 'booking', itemId: id, actorId: actor, action: 'admin_updated',
        reason: JSON.stringify(input).slice(0, 500),
      } });
      const directCancel = saved.status === 'Cancelled' && existing.status !== 'Cancelled';
      const directReschedule = saved.date !== existing.date && saved.status === 'Rescheduled';
      const assignedEditNeedsUpdate = existing.status === 'Assigned' && material && input.date === undefined &&
        ['service', 'preferredTime', 'address', 'pickupAddress', 'deliveryAddress', 'amount'].some((key) => (input as unknown as Record<string, unknown>)[key] !== undefined);
      if (assignedEditNeedsUpdate) await tx.approvalOutbox.create({ data: {
        eventType: 'BOOKING_EDIT_APPROVED', aggregateId: id,
        payload: { bookingUuid: id, bookingNo: saved.bookingNo, type: 'edit', requestedBy: actor, decidedBy: actor, reason: 'Admin direct update', needsUpdate: true } as Prisma.InputJsonValue,
      } });
      if (directCancel || directReschedule) await tx.approvalOutbox.create({ data: {
        eventType: directCancel ? 'BOOKING_CANCEL_APPROVED' : 'BOOKING_RESCHEDULE_APPROVED',
        aggregateId: id,
        payload: { bookingUuid: id, bookingNo: saved.bookingNo, type: directCancel ? 'cancel' : 'reschedule', requestedBy: actor, decidedBy: actor, reason: 'Admin direct update', needsUpdate: false } as Prisma.InputJsonValue,
      } });
      if (directCancel) await this.notifications.add(tx, cancelledNotices(saved, actor));
      else if (directReschedule) await this.notifications.add(tx, rescheduledNotices(saved, actor));
      return saved;
    });
    const changedDate = updatedBooking.date !== existing.date;
    const cancelled = updatedBooking.status === 'Cancelled' && existing.status !== 'Cancelled';
    const rescheduled = changedDate && updatedBooking.status === 'Rescheduled';
    const editableFields = ['client', 'fullName', 'service', 'date', 'preferredTime', 'amount', 'address', 'pickupAddress', 'deliveryAddress', 'contact', 'email', 'notes', 'itemDetails', 'specialInstructions', 'discrepancyNote', 'flagged', 'permitRequired'] as const;
    const inputValues = input as unknown as Record<string, unknown>;
    const existingValues = existing as unknown as Record<string, unknown>;
    const edited = editableFields.some((key) => inputValues[key] !== undefined &&
      JSON.stringify(inputValues[key]) !== JSON.stringify(existingValues[key]));
    if (cancelled || rescheduled || edited) {
      await this.customerNotifications.sendBookingUpdate(
        { ...updatedBooking, email: existing.email },
        cancelled ? 'cancelled' : rescheduled ? 'rescheduled' : 'edited',
        existing.date,
      );
    }
    return updatedBooking;
  }

  async command(id: string, input: Record<string, unknown>) {
    if (!uuid(id)) throw new BadRequestException('Invalid booking ID');
    const commandId = input.commandId;
    const expectedVersion = input.expectedVersion;
    const kind = input.kind;
    const reference = input.reference;
    if (typeof commandId !== 'string' || !uuid(commandId) || !Number.isInteger(expectedVersion) ||
      typeof kind !== 'string' || !['ConfirmAssignment', 'ReleaseAssignment', 'ReassignVehicle', 'ConfirmWorkCompletion', 'SetPaymentHold'].includes(kind)) {
      throw new BadRequestException('Invalid internal booking command');
    }
    if (['ConfirmAssignment', 'ReleaseAssignment', 'ReassignVehicle'].includes(kind) && (typeof reference !== 'string' || !uuid(reference))) {
      throw new BadRequestException('Assignment reference is required');
    }
    if (kind === 'SetPaymentHold' && typeof input.paymentHold !== 'boolean') {
      throw new BadRequestException('paymentHold must be boolean');
    }
    // The team details only feed the customer email, so they stay out of the duplicate-command check:
    // a retry is still the same command even if a crew member's name was edited in between.
    const { team: rawTeam, ...commandInput } = input;
    const team = kind === 'ConfirmAssignment' ? assignedTeam(rawTeam) : undefined;
    const payloadHash = createHash('sha256').update(JSON.stringify({ id, input: commandInput })).digest('hex');
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))::text`;
      const previous = await tx.internalBookingCommand.findUnique({ where: { commandId } });
      if (previous) {
        if (previous.payloadHash !== payloadHash) throw new ConflictException('Command ID reused with different content');
        return { ...previous.result as object, duplicate: true };
      }
      const booking = await tx.booking.findUnique({ where: { id } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.version !== expectedVersion) throw new ConflictException('Booking version changed; reload and retry');
      let data: Prisma.BookingUpdateInput;
      switch (kind) {
        case 'ConfirmAssignment':
          if (!['For Plotting', 'Rescheduled'].includes(booking.status) || booking.operationalHold || booking.paymentHold) {
            throw new ConflictException('Booking cannot be assigned');
          }
          if (await tx.bookingChangeRequest.findFirst({ where: { bookingUuid: id, status: 'Pending' }, select: { id: true } })) {
            throw new ConflictException('This booking has a pending reschedule or cancellation request');
          }
          data = { status: 'Assigned', operationalHold: true, assignmentReference: reference as string, version: { increment: 1 } };
          break;
        case 'ReassignVehicle':
          // Spec bms/0056 amendment: a truck swap on a flagged booking; the date and crew are unchanged.
          if (booking.status !== 'Needs Reschedule' || booking.rescheduleApprovalRequired || booking.paymentHold || booking.assignmentReference !== reference) {
            throw new ConflictException('Booking is not waiting for a replacement truck');
          }
          if (await tx.bookingChangeRequest.findFirst({ where: { bookingUuid: id, status: 'Pending' }, select: { id: true } })) {
            throw new ConflictException('This booking has a pending reschedule or cancellation request');
          }
          data = { status: 'Assigned', operationalHold: true, version: { increment: 1 } };
          if (typeof input.actor === 'string' && uuid(input.actor)) {
            await tx.approvalAuditEvent.create({ data: { itemType: 'booking', itemId: id, actorId: input.actor, action: 'truck_replaced' } });
          }
          break;
        case 'ReleaseAssignment':
          if (booking.assignmentReference !== reference || booking.status !== 'Assigned') {
            throw new ConflictException('Assignment does not match the active booking');
          }
          data = { status: 'For Plotting', operationalHold: false, assignmentReference: null, version: { increment: 1 } };
          break;
        case 'ConfirmWorkCompletion':
          if (booking.status !== 'Assigned' || !booking.operationalHold) {
            throw new ConflictException('Only assigned work can be completed');
          }
          data = { status: 'Completed', version: { increment: 1 } };
          break;
        default:
          if (booking.status === 'Cancelled' && input.paymentHold === false) {
            throw new ConflictException('Cancelled payment state requires review');
          }
          data = { paymentHold: input.paymentHold as boolean, version: { increment: 1 } };
      }
      const updated = await tx.booking.update({ where: { id }, data });
      if (kind === 'ConfirmAssignment' && typeof input.actor === 'string' && uuid(input.actor)) {
        await tx.approvalAuditEvent.create({ data: { itemType: 'booking', itemId: id, actorId: input.actor, action: 'assigned' } });
      }
      const result = { applied: true, duplicate: false, bookingId: id, version: updated.version, status: updated.status };
      await tx.internalBookingCommand.create({ data: {
        commandId, bookingUuid: id, kind, payloadHash, result: result as Prisma.InputJsonValue,
      } });
      return result;
    });
    if ('applied' in result && result.applied && !result.duplicate && (kind === 'ConfirmAssignment' || kind === 'ConfirmWorkCompletion')) {
      const booking = await this.get(id);
      await this.customerNotifications.sendTrackingStatusUpdate(booking, kind === 'ConfirmAssignment' ? 'Team assigned' : 'Delivered', team);
    }
    return result;
  }

  async notifyTrackingUpdate(id: string, update: string) {
    if (!uuid(id)) throw new BadRequestException('Invalid booking ID');
    if (!['Pick-up in Progress', 'In Transit', 'Delivered'].includes(update)) throw new BadRequestException('Invalid tracking update');
    const booking = await this.get(id);
    await this.customerNotifications.sendTrackingStatusUpdate(booking, update);
    return { sent: Boolean(booking.email) };
  }
}
