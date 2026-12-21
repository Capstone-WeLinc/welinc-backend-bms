import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { BookingClient, BookingRecord } from '../booking-client.service';
import { DispatchClient, type DispatchTripContext } from '../dispatch-client.service';
import { queueNotifications } from '../notifications/notification-outbox';
import { postServiceReadyNotices } from '../notifications/completion-notices';
import type { FlowDOdometerOutbox, WorkOutcome } from '@prisma/client';
import { amountDueCents, postServiceStatusOf, priceAddOns, storedAddOns } from './post-service-rules';
import { TripOdometerVmmsOutboxService } from '../integrations/vmms/trip-odometer-vmms-outbox.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_POST_SERVICE_ADD_ON_UNITS = 50;

/** The mobile app's payment choices, as the web's Daily Sales names them (spec bms/0022). */
const REPORTED_PAYMENT: Record<string, string> = { CASH: 'Cash', BANK_TRANSFER: 'BDO', GCASH: 'GCash', XENDIT: 'Xendit' };
const REPORTED_ADD_ON_PAYMENT: Record<string, string> = { ...REPORTED_PAYMENT, COD: 'Cash', UNPAID: 'Unpaid' };

/** What a driver's form adds to a save, besides the shared post-service fields. */
type TeamSubmission = {
  baseVersion: string | null; submittedAt: Date | null;
  reportedVmmsVehicleId: string | null; reportedOdometerReceivedAt: Date;
  reportedPaymentMethod: string | null; reportedAddOnPayment: string | null;
  reportedOdometerKm: number | null;
};

/**
 * Who is saving. `web`: Customer Support or Admin on the Post-Service page. `team`: the assigned
 * driver from the mobile app. `retry`: Admin re-sending a stuck completion; it changes no owner.
 */
type SaveSource = { kind: 'web' } | { kind: 'retry' } | { kind: 'team'; submission: TeamSubmission };

const changedByOffice = (current: unknown) => new ConflictException({
  code: 'POST_SERVICE_CHANGED', message: 'The office updated this record. Check it and submit again if needed.', current,
});
/** Spec bms/0039: once Customer Service finalizes a record, nobody can change it. */
const alreadyFinalized = () => new ConflictException({
  code: 'POST_SERVICE_FINALIZED', message: 'This post-service record is finalized and can no longer be changed.',
});

function optionalText(value: unknown, name: string, max: number): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > max) throw new BadRequestException(`Invalid ${name}`);
  return value.trim() || null;
}

function bookingMethod(value?: string | null) {
  const text = String(value ?? '').toLowerCase();
  if (text.includes('gcash')) return 'GCash';
  if (text.includes('xendit')) return 'Xendit';
  if (/\bbdo\b|bank/.test(text)) return 'BDO';
  if (/\bcod\b|cash/.test(text)) return 'Cash';
  return null;
}

/** Spec bms/0038: GET /post-service/page. */
export interface PostServicePageQuery {
  rules: 'admin' | 'cs';
  tab?: 'All' | 'Pending Review' | 'Returned' | 'Completed' | 'Issue Reported';
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page: number;
  pageSize: number | 'all';
}

@Injectable()
export class WorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingClient,
    private readonly dispatch: DispatchClient,
    private readonly flowDOutbox: TripOdometerVmmsOutboxService,
  ) {}

  private isCancelled(booking: BookingRecord) {
    return /^cancelled?$/i.test(String(booking.status).trim());
  }

  private async ensurePostServiceReady(bookingId: string) {
    const ready = await this.dispatch.postServiceReadyBookingUuids();
    if (!ready.includes(bookingId)) {
      throw new ConflictException('Post-service is available after the booking is assigned, required dispatch details are complete, and the job order is distributed');
    }
  }

  private ensureNotCancelled(booking: BookingRecord) {
    if (this.isCancelled(booking)) {
      throw new ConflictException('Cancelled bookings cannot proceed through post-service');
    }
  }

  private async format(booking: BookingRecord, includeVmmsOdometerHandoff = false) {
    return (await this.formatMany([booking], includeVmmsOdometerHandoff))[0];
  }

  /**
   * Spec bms/0038: post-service rows for many bookings with three queries (work outcomes, verified
   * collections in creation order, their synced refunds) instead of two or three per booking.
   */
  private async formatMany(bookings: BookingRecord[], includeVmmsOdometerHandoff = false) {
    if (!bookings.length) return [];
    const ids = bookings.map((booking) => booking.id);
    const [outcomes, collections] = await Promise.all([
      this.prisma.workOutcome.findMany({ where: { bookingUuid: { in: ids } } }),
      this.prisma.collection.findMany({ where: { bookingUuid: { in: ids }, status: 'VERIFIED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ]);
    const handoffs = includeVmmsOdometerHandoff ? await this.prisma.flowDOdometerOutbox.findMany({
      where: { bookingUuid: { in: ids } },
      select: {
        bookingUuid: true, status: true, blockReason: true,
        attempts: true, lastStatusCode: true, lastError: true, createdAt: true, deliveredAt: true,
      },
    }) : [];
    const refunds = collections.length ? await this.prisma.refund.findMany({
      where: { collectionId: { in: collections.map((item) => item.id) }, projectionState: 'SYNCED' },
    }) : [];
    const outcomeBy = new Map(outcomes.map((outcome) => [outcome.bookingUuid, outcome]));
    const handoffBy = new Map(handoffs.map((handoff) => [handoff.bookingUuid, handoff]));
    const collectionsBy = new Map<string, typeof collections>();
    for (const item of collections) collectionsBy.set(item.bookingUuid, [...(collectionsBy.get(item.bookingUuid) ?? []), item]);
    return bookings.map((booking) => {
      const own = collectionsBy.get(booking.id) ?? [];
      const ownIds = new Set(own.map((item) => item.id));
      return this.formatRow(
        booking,
        outcomeBy.get(booking.id) ?? null,
        own,
        refunds.filter((item) => ownIds.has(item.collectionId)),
        handoffBy.get(booking.id) ?? null,
        includeVmmsOdometerHandoff,
      );
    });
  }

  private formatRow(
    booking: BookingRecord,
    outcome: WorkOutcome | null,
    collections: { amount: unknown; method: string }[],
    refunds: { amount: unknown }[],
    handoff: Pick<FlowDOdometerOutbox, 'status' | 'blockReason' | 'attempts' | 'lastStatusCode' | 'lastError' | 'createdAt' | 'deliveredAt'> | null,
    includeVmmsOdometerHandoff: boolean,
  ) {
    const paid = collections.reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0) -
      refunds.reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0);
    // Spec bms/0039: the client owes the booking amount plus the add-ons recorded after the trip.
    const addOnTotal = Math.round(Number(outcome?.addOnTotal ?? 0) * 100);
    const due = amountDueCents(booking.amount, addOnTotal / 100);
    const downpayment = booking.downpayment == null ? 0 : Math.round(Number(booking.downpayment) * 100);
    const settled = paid + downpayment;
    return {
      bookingId: booking.bookingId, bookingNo: booking.bookingNo, client: booking.client,
      service: booking.service, date: booking.date, status: booking.status,
      amount: booking.amount === null ? null : Number(booking.amount),
      addOnItems: storedAddOns(outcome?.addOnItems), addOnTotal: addOnTotal / 100,
      amountDue: due === null ? null : due / 100,
      paymentStatus: settled === 0 ? 'Pending' : due !== null && settled >= due ? 'Paid' : 'Partial',
      amountPaid: paid / 100, downpayment: downpayment / 100,
      remainingBalance: due === null ? null : Math.max(0, due - settled) / 100, paymentMethod: collections.at(-1)?.method ?? null,
      requestedPaymentMethod: booking.requestedPaymentMethod ?? null,
      protectiveMaterials: booking.protectiveMaterials,
      postServiceStatus: outcome ? postServiceStatusOf({ ...outcome, returned: !!outcome.returnedAt }) : 'Pending Review',
      finalized: outcome?.finalized ?? false,
      arrivalTime: outcome?.arrivalTime ?? null, additionalMaterials: outcome?.additionalMaterials ?? [],
      issueReported: outcome?.issueReported ?? false, issueDetails: outcome?.issueDetails ?? null,
      completionNotes: outcome?.completionNotes ?? null, finalizedAt: outcome?.finalizedAt ?? null,
      finalizedBy: outcome?.finalizedBy ?? null,
      // What the driver sent from the mobile app, shown to Customer Service as reference (spec bms/0039)
      submittedBy: outcome?.submittedBy ?? null, submittedAt: outcome?.submittedAt ?? null,
      reportedPaymentMethod: outcome?.reportedPaymentMethod ?? null,
      reportedAddOnPayment: outcome?.reportedAddOnPayment ?? null,
      reportedOdometerKm: outcome?.reportedOdometerKm == null ? null : Number(outcome.reportedOdometerKm),
      reportedOdometerReceivedAt: outcome?.reportedOdometerReceivedAt ?? null,
      ...(includeVmmsOdometerHandoff && { vmmsOdometerHandoff: handoff ? {
        status: handoff.status,
        blockReason: handoff.blockReason,
        attempts: handoff.attempts,
        lastStatusCode: handoff.lastStatusCode,
        lastError: handoff.lastError,
        createdAt: handoff.createdAt,
        deliveredAt: handoff.deliveredAt,
        retryAvailable: this.flowDOutbox.isDeliveryEnabled() && handoff.status === 'FAILED',
      } : null }),
      returnedAt: outcome?.returnedAt ?? null, returnedBy: outcome?.returnedBy ?? null,
      returnReason: outcome?.returnReason ?? null,
      // The record as read, sent back on finalize so CS finalizes what it saw
      version: outcome?.updatedAt.toISOString() ?? null,
    };
  }

  async list(includeVmmsOdometerHandoff = false) {
    const [bookings, readyUuids, submittedWork] = await Promise.all([
      this.bookings.list(),
      this.dispatch.postServiceReadyBookingUuids(),
      this.prisma.workOutcome.findMany({
        where: { status: 'COMPLETED', arrivalTime: { not: null } },
        select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true },
      }),
    ]);
    const ready = new Set(readyUuids);
    const submitted = new Set(submittedWork
      .filter((work) => work.arrivalTime?.trim() && (!work.issueReported || work.issueDetails?.trim()))
      .map((work) => work.bookingUuid));
    return this.formatMany(bookings.filter((item) =>
      ready.has(item.id) && submitted.has(item.id) && !this.isCancelled(item),
    ), includeVmmsOdometerHandoff);
  }

  /**
   * Spec bms/0042: the rows list() would give for these bookings only (ready in dispatch, report
   * submitted, not cancelled), for the Job Order page's amounts and payment status, one page at a time.
   */
  async forBookings(ids: unknown, includeVmmsOdometerHandoff = false) {
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return [];
    const [bookings, readyUuids, submittedWork] = await Promise.all([
      this.bookings.byIds(ids as string[]),
      this.dispatch.postServiceReadyBookingUuids(ids as string[]),
      this.prisma.workOutcome.findMany({
        where: { bookingUuid: { in: ids as string[] }, status: 'COMPLETED', arrivalTime: { not: null } },
        select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true },
      }),
    ]);
    const ready = new Set(readyUuids);
    const submitted = new Set(submittedWork
      .filter((work) => work.arrivalTime?.trim() && (!work.issueReported || work.issueDetails?.trim()))
      .map((work) => work.bookingUuid));
    return this.formatMany(bookings.filter((item) =>
      ready.has(item.id) && submitted.has(item.id) && !this.isCancelled(item),
    ), includeVmmsOdometerHandoff);
  }

  /**
   * Spec bms/0038: one page of the Admin or CS Post-Service list, with its tab, search and date
   * filters and its four counts, done on the server with each page's own rules (rules=admin|cs).
   * The list is the same as list(): ready in dispatch, report submitted, not cancelled, newest
   * booking first. Only the summaries needed to filter are read for every record; full rows are
   * built for the page shown (or every filtered row, for "All rows" and exports).
   */
  async page(query: PostServicePageQuery, includeVmmsOdometerHandoff = false) {
    const submittedWork = (await this.prisma.workOutcome.findMany({
      where: { status: 'COMPLETED', arrivalTime: { not: null } },
      select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true, finalized: true, returnedAt: true },
    })).filter((work) => work.arrivalTime?.trim() && (!work.issueReported || work.issueDetails?.trim()));
    const workBy = new Map(submittedWork.map((work) => [work.bookingUuid, work]));
    const ids = [...workBy.keys()];
    const [readyUuids, summaries] = ids.length
      ? await Promise.all([this.dispatch.postServiceReadyBookingUuids(ids), this.bookings.summaries(ids)])
      : [[], []];
    const ready = new Set(readyUuids);
    const rows = summaries
      .filter((summary) => ready.has(summary.id) && !/^cancelled?$/i.test(String(summary.status).trim()))
      .map((summary) => {
        const work = workBy.get(summary.id)!;
        return { ...summary, postServiceStatus: postServiceStatusOf({ ...work, returned: !!work.returnedAt }), issueReported: work.issueReported };
      });

    // Spec bms/0039: both pages read the same status; only the search differs between them.
    const cs = query.rules === 'cs';
    const counts = {
      total: rows.length,
      pendingReview: rows.filter((row) => row.postServiceStatus === 'Pending Review').length,
      returned: rows.filter((row) => row.postServiceStatus === 'Returned').length,
      completed: rows.filter((row) => row.postServiceStatus === 'Completed').length,
      issues: rows.filter((row) => row.issueReported === true).length,
    };

    // Admin searches the text as typed; CS trims it first
    const search = (cs ? (query.search ?? '').trim() : query.search ?? '').toLowerCase();
    const filtered = rows.filter((row) => {
      const matchSearch = (cs && !search) || String(row.bookingNo ?? '').toLowerCase().includes(search) || row.client.toLowerCase().includes(search);
      const tab = query.tab ?? 'All';
      const matchTab = tab === 'All' || row.postServiceStatus === tab;
      const day = String(row.date || '').slice(0, 10);
      const matchDate = (!query.dateFrom || day >= query.dateFrom) && (!query.dateTo || day <= query.dateTo);
      return matchSearch && matchTab && matchDate;
    });

    const size = query.pageSize === 'all' ? Math.max(1, filtered.length) : query.pageSize;
    const totalPages = Math.max(1, Math.ceil(filtered.length / size));
    const page = Math.min(Math.max(1, query.page), totalPages);
    const shown = filtered.slice((page - 1) * size, page * size);
    const full = new Map((await this.bookings.byIds(shown.map((row) => row.id))).map((booking) => [booking.id, booking]));
    const items = await this.formatMany(
      shown.map((row) => full.get(row.id)).filter((booking): booking is BookingRecord => Boolean(booking)),
      includeVmmsOdometerHandoff,
    );
    return { items, total: filtered.length, page, pageSize: query.pageSize, counts };
  }

  /**
   * Spec bms/0033: the post-service figures the Admin and CS dashboards show, without loading every
   * booking. Only work not yet finalized can be "to verify" or an open issue, so only those outcomes
   * are read, then checked the way the post-service list checks them (details recorded, ready in
   * dispatch, booking not cancelled). Spec bms/0039: open means not finalized by Customer Service.
   */
  async dashboard() {
    const open = (await this.prisma.workOutcome.findMany({
      where: { status: 'COMPLETED', arrivalTime: { not: null }, finalized: false },
      select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true, returnedAt: true },
    })).filter((work) => !work.returnedAt && work.arrivalTime?.trim() && (!work.issueReported || work.issueDetails?.trim()));
    if (!open.length) return { toVerify: 0, issues: 0 };
    const ids = open.map((work) => work.bookingUuid);
    const [readyUuids, bookings] = await Promise.all([this.dispatch.postServiceReadyBookingUuids(ids), this.bookings.byIds(ids)]);
    const ready = new Set(readyUuids);
    const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
    const shown = open.filter((work) => ready.has(work.bookingUuid) && bookingById.has(work.bookingUuid) && !this.isCancelled(bookingById.get(work.bookingUuid)!));
    return {
      issues: shown.filter((work) => work.issueReported).length,
      // Every open record without an issue waits in Pending Review (the driver's submission already
      // marks the booking Completed, so the booking status no longer tells them apart).
      toVerify: shown.filter((work) => !work.issueReported).length,
    };
  }

  async get(id: string, includeVmmsOdometerHandoff = false) {
    const booking = await this.bookings.resolve(id);
    this.ensureNotCancelled(booking);
    await this.ensurePostServiceReady(booking.id);
    return this.format(booking, includeVmmsOdometerHandoff);
  }

  async pending() {
    const outcomes = await this.prisma.workOutcome.findMany({ where: { status: 'PENDING' }, orderBy: { updatedAt: 'desc' } });
    const activeOutcomes = await Promise.all(outcomes.map(async (outcome) => ({
      outcome,
      booking: await this.bookings.get(outcome.bookingUuid),
    })));
    return activeOutcomes
      .filter(({ booking }) => !this.isCancelled(booking))
      .map(({ outcome }) => outcome);
  }

  async retry(id: string, actor: string) {
    const outcome = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: id } });
    if (!outcome) throw new NotFoundException('Work outcome not found');
    if (outcome.status !== 'PENDING') throw new ConflictException('Only pending work confirmation can be retried');
    return this.save(id, {
      status: 'Completed', postServiceStatus: outcome.postServiceStatus, arrivalTime: outcome.arrivalTime,
      additionalMaterials: outcome.additionalMaterials, issueReported: outcome.issueReported,
      issueDetails: outcome.issueDetails, completionNotes: outcome.completionNotes,
    }, actor, { kind: 'retry' });
  }

  async retryVmmsOdometer(id: string) {
    const booking = await this.bookings.resolve(id);
    return this.flowDOutbox.retryFailed(booking.id);
  }

  async upsert(id: string, input: Record<string, unknown>, actor: string) {
    if (['paymentStatus', 'paymentMethod', 'amountPaid'].some((field) => input[field] !== undefined)) {
      throw new BadRequestException('Work completion cannot record a payment; use Collections');
    }
    return this.save(id, input, actor, { kind: 'web' });
  }

  /** CS returns the Driver's submission for correction without changing trip completion. */
  async returnForCorrection(id: string, body: Record<string, unknown>, actor: string) {
    const booking = await this.bookings.resolve(id);
    this.ensureNotCancelled(booking);
    await this.ensurePostServiceReady(booking.id);
    const existing = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id } });
    if (!existing || existing.status === 'DRAFT' || !existing.submittedAt) {
      throw new ConflictException('Only a Driver-submitted post-service record can be returned');
    }
    if (existing.finalized) throw alreadyFinalized();
    const reason = optionalText(body.reason, 'return reason', 500);
    if (!reason) throw new BadRequestException('Enter a reason for returning this record');
    if (typeof body.version !== 'string' || body.version !== existing.updatedAt.toISOString()) {
      throw new ConflictException({ code: 'POST_SERVICE_CHANGED', message: 'This record changed since you opened it. Reload it before returning it.', current: await this.get(booking.id) });
    }
    const returnedAt = new Date();
    const { count } = await this.prisma.workOutcome.updateMany({
      where: { bookingUuid: booking.id, updatedAt: existing.updatedAt, finalized: false },
      data: { returnedAt, returnedBy: actor, returnReason: reason, lastEditedBy: actor, postServiceStatus: 'Returned' },
    });
    if (!count) {
      const now = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id }, select: { finalized: true } });
      if (now?.finalized) throw alreadyFinalized();
      throw new ConflictException({ code: 'POST_SERVICE_CHANGED', message: 'This record changed since you opened it. Reload it before returning it.', current: await this.get(booking.id) });
    }
    return this.get(booking.id);
  }

  /**
   * Spec bms/0039: Customer Service verifies a submitted record and finalizes it. The record must
   * be complete (work confirmed, arrival time, issue details when an issue is reported) and unchanged
   * since CS read it (`version`). It then shows Completed, or keeps Issue Reported, and nobody can
   * change it again. Finalization records the driver's reported payment directly and creates the
   * booking's Daily Sales transaction; neither requires a later Admin payment approval.
   */
  async finalize(id: string, body: Record<string, unknown>, actor: string) {
    const booking = await this.bookings.resolve(id);
    this.ensureNotCancelled(booking);
    await this.ensurePostServiceReady(booking.id);
    const existing = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id } });
    if (!existing || existing.status === 'DRAFT') throw new ConflictException('Only a submitted post-service record can be finalized');
    if (existing.finalized) throw alreadyFinalized();
    if (existing.returnedAt) throw new ConflictException('This record was returned to the Driver and must be resubmitted before finalizing');
    if (typeof body.version !== 'string' || body.version !== existing.updatedAt.toISOString()) {
      throw new ConflictException({ code: 'POST_SERVICE_CHANGED', message: 'This record changed since you opened it. Check it and finalize again.', current: await this.get(booking.id) });
    }
    if (existing.status !== 'COMPLETED') {
      throw new ConflictException('The booking has not confirmed this work yet; try again in a moment');
    }
    const missing = [
      !existing.arrivalTime?.trim() && 'arrival time',
      existing.issueReported && !existing.issueDetails?.trim() && 'issue details',
    ].filter(Boolean);
    if (missing.length) throw new BadRequestException(`Enter the ${missing.join(' and ')} before finalizing`);
    if (booking.amount == null) throw new ConflictException('Booking amount is unavailable; cannot record the finalized sale');
    const paymentMethod = existing.reportedPaymentMethod ?? bookingMethod(booking.requestedPaymentMethod);
    if (!paymentMethod) throw new BadRequestException('A payment method is required before finalizing this record');
    const addOnMethod = existing.reportedAddOnPayment && existing.reportedAddOnPayment !== 'Unpaid'
      ? existing.reportedAddOnPayment : null;
    const finalizedAt = new Date();
    const dateParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(finalizedAt);
    const datePart = (type: string) => dateParts.find((part) => part.type === type)?.value ?? '';
    const reportDate = `${datePart('year')}-${datePart('month')}-${datePart('day')}`;
    const fleet = await this.dispatch.snapshot(booking.id);
    let tripContext: DispatchTripContext | null = null;
    let tripContextError: string | null = null;
    if (existing.flowDEligible) {
      try {
        tripContext = await this.dispatch.tripContext(booking.id);
      } catch (error) {
        if (!(error instanceof ServiceUnavailableException)) throw error;
        tripContextError = 'DISPATCH_CONTEXT_UNAVAILABLE';
      }
    }
    const bookingCents = Math.round(Number(booking.amount) * 100);
    const downpaymentCents = Math.round(Number(booking.downpayment ?? 0) * 100);
    const bookingBalanceCents = Math.max(0, bookingCents - downpaymentCents);
    const addOnCents = Math.round(Number(existing.addOnTotal) * 100);
    const { count } = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`date:${reportDate}`}, 0))`;
      const changed = await tx.workOutcome.updateMany({
        where: { bookingUuid: booking.id, updatedAt: existing.updatedAt, finalized: false },
        data: {
          finalized: true, finalizedBy: actor, finalizedAt, lastEditedBy: actor,
          postServiceStatus: postServiceStatusOf({ issueReported: existing.issueReported, finalized: true }),
        },
      });
      if (changed.count !== 1) return changed;
      if (existing.flowDEligible) {
        await this.flowDOutbox.createForFinalization(tx, {
          bookingUuid: booking.id,
          expectedVmmsVehicleId: existing.reportedVmmsVehicleId,
          tripContext,
          tripContextError,
          odometerKm: existing.reportedOdometerKm === null ? null : Number(existing.reportedOdometerKm),
          completedAt: existing.submittedAt,
        });
      }
      await tx.dailySalesTransaction.create({ data: {
        bookingUuid: booking.id, bookingId: booking.bookingId, bookingNo: booking.bookingNo,
        clientName: booking.client, reportDate, finalizedAt, finalizedBy: actor,
        bookingAmount: String(booking.amount), addOnAmount: existing.addOnTotal,
        totalAmount: (bookingCents + addOnCents) / 100,
        bookingMethod: paymentMethod, addOnMethod, ...fleet, issueReported: existing.issueReported,
      } });
      const paymentRows = [
        { component: 'booking', value: bookingBalanceCents, method: paymentMethod },
        { component: 'addons', value: addOnMethod ? addOnCents : 0, method: addOnMethod },
      ].filter((item): item is { component: string; value: number; method: string } => !!item.method && item.value > 0);
      for (const item of paymentRows) {
        const collection = await tx.collection.create({ data: {
          idempotencyKey: randomUUID(), sourceKey: `${booking.id}:post-service:${item.component}`,
          bookingUuid: booking.id, bookingIdAlias: booking.bookingId, bookingNo: booking.bookingNo,
          clientName: booking.client, ...fleet, amount: (item.value / 100).toFixed(2), method: item.method,
          reference: `POST-SERVICE:${booking.bookingNo}:${item.component.toUpperCase()}`.slice(0, 100),
          collectedAt: finalizedAt, businessDate: reportDate, status: 'VERIFIED', recordedBy: actor,
          verifiedBy: actor, verifiedAt: finalizedAt, submittedAt: finalizedAt,
        } });
        await tx.approvalAuditEvent.create({ data: { itemType: 'collection', itemId: collection.id, actorId: actor, action: 'submitted' } });
        await tx.approvalAuditEvent.create({ data: { itemType: 'collection', itemId: collection.id, actorId: actor, action: 'verified' } });
      }
      return changed;
    });
    if (!count) {
      const now = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id }, select: { finalized: true } });
      if (now?.finalized) throw alreadyFinalized();
      throw new ConflictException({ code: 'POST_SERVICE_CHANGED', message: 'This record changed since you opened it. Check it and finalize again.', current: await this.get(booking.id) });
    }
    return this.get(booking.id);
  }

  /**
   * The post-service state of every booking this driver is assigned to, for the mobile app: whether a
   * form was sent, whether the office finalized it, and its `version` (spec bms/0022).
   */
  async teamStatus(actor: string) {
    const bookingUuids = await this.dispatch.driverBookingUuids(actor);
    const outcomes = bookingUuids.length
      ? await this.prisma.workOutcome.findMany({ where: { bookingUuid: { in: bookingUuids } } })
      : [];
    const byBooking = new Map(outcomes.map((item) => [item.bookingUuid, item]));
    return {
      items: bookingUuids.map((bookingUuid) => {
        const outcome = byBooking.get(bookingUuid);
        return {
          bookingUuid,
          submitted: !!outcome && outcome.status !== 'DRAFT',
          finalized: outcome?.finalized ?? false,
          returned: !!outcome?.returnedAt,
          returnReason: outcome?.returnReason ?? null,
          version: outcome?.updatedAt.toISOString() ?? null,
        };
      }),
    };
  }

  /** The record as the driver's app sees it: the web's view, the driver's report, the lock and the version. */
  private async teamView(booking: BookingRecord) {
    const base = await this.format(booking);
    return {
      ...base,
      vmmsOdometerHandoff: null,
      bookingUuid: booking.id,
      submittedAt: base.submittedAt?.toISOString() ?? null,
      postServiceLocked: base.finalized,
      // The status no longer says whether the service was done (an open record is Pending Review either way)
      serviceCompleted: await this.prisma.workOutcome.count({ where: { bookingUuid: booking.id, status: { not: 'DRAFT' } } }) > 0,
    };
  }

  /**
   * A driver's post-service form from the mobile app (spec bms/0022). Only the assigned driver may
   * send it. It never makes the driver the finalizer, and it is refused when the office finalized
   * the record or changed it after the copy the phone was editing.
   */
  async submitFromTeam(bookingUuid: string, body: Record<string, unknown>, actor: string) {
    const receivedAt = new Date();
    if (!UUID.test(bookingUuid)) throw new BadRequestException('Invalid booking ID');
    if (!(await this.dispatch.driverBookingUuids(actor)).includes(bookingUuid)) {
      throw new ForbiddenException("This job order isn't assigned to you as driver");
    }
    const addOns = body.addOns ?? [];
    if (!Array.isArray(addOns) || addOns.length > MAX_POST_SERVICE_ADD_ON_UNITS || addOns.some((item) => typeof item !== 'string' || !item.trim() || item.length > 150)) {
      throw new BadRequestException('Invalid add-ons');
    }
    if (body.serviceCompleted !== undefined && typeof body.serviceCompleted !== 'boolean' ||
      body.issueReported !== undefined && typeof body.issueReported !== 'boolean') {
      throw new BadRequestException('Invalid work completion details');
    }
    const paymentMethod = body.paymentMethod == null ? null : REPORTED_PAYMENT[String(body.paymentMethod)];
    const addOnPayment = body.addOnPayment == null ? null : REPORTED_ADD_ON_PAYMENT[String(body.addOnPayment)];
    if (paymentMethod === undefined || addOnPayment === undefined) throw new BadRequestException('Invalid payment method');
    const odometerKm = body.odometerKm == null ? null : body.odometerKm;
    if (odometerKm !== null && (
      typeof odometerKm !== 'number' || !Number.isFinite(odometerKm) || odometerKm < 0 ||
      odometerKm > 9999999999.99 || !/^\d+(?:\.\d{1,2})?$/.test(String(odometerKm))
    )) {
      throw new BadRequestException('Invalid closing odometer reading');
    }
    const submittedVmmsVehicleId = body.vmmsVehicleId;
    let reportedVmmsVehicleId: string | null;
    if (Object.prototype.hasOwnProperty.call(body, 'vmmsVehicleId')) {
      if (submittedVmmsVehicleId === null) {
        reportedVmmsVehicleId = null;
      } else if (typeof submittedVmmsVehicleId === 'string' && UUID.test(submittedVmmsVehicleId)) {
        reportedVmmsVehicleId = submittedVmmsVehicleId;
      } else {
        throw new BadRequestException('Invalid VMMMS vehicle ID');
      }
    } else {
      // Older mobile clients do not include the offline vehicle snapshot.
      reportedVmmsVehicleId = await this.dispatch.assignedVehicleId(bookingUuid);
    }
    const submittedAt = body.submittedAt == null ? null : new Date(String(body.submittedAt));
    if (submittedAt && !Number.isFinite(submittedAt.getTime())) throw new BadRequestException('Invalid submission time');
    if (body.baseVersion != null && typeof body.baseVersion !== 'string') throw new BadRequestException('Invalid version');
    const issueReported = body.issueReported === true;
    const done = body.serviceCompleted === true || issueReported;
    // The status follows from the issue checkbox (spec bms/0039); the driver never sets it.
    return this.save(bookingUuid, {
      ...(done && { status: 'Completed' }),
      arrivalTime: optionalText(body.arrivalTime, 'arrival time', 20),
      additionalMaterials: (addOns as string[]).map((item) => item.trim()),
      completionNotes: optionalText(body.completionNotes, 'completion notes', 5000),
      issueReported,
      issueDetails: optionalText(body.issueDetails, 'issue details', 5000),
    }, actor, { kind: 'team', submission: {
      baseVersion: (body.baseVersion as string | null | undefined) ?? null, submittedAt,
      reportedVmmsVehicleId, reportedOdometerReceivedAt: receivedAt,
      reportedPaymentMethod: paymentMethod, reportedAddOnPayment: addOnPayment,
      reportedOdometerKm: odometerKm,
    } });
  }

  private async save(id: string, input: Record<string, unknown>, actor: string, source: SaveSource) {
    const booking = await this.bookings.resolve(id);
    this.ensureNotCancelled(booking);
    await this.ensurePostServiceReady(booking.id);
    const completionNotes = input.completionNotes == null ? null : String(input.completionNotes).trim();
    const issueReported = input.issueReported === true;
    const issueDetails = input.issueDetails == null ? null : String(input.issueDetails).trim();
    const arrivalTime = input.arrivalTime == null ? null : String(input.arrivalTime);
    const additionalMaterials = input.additionalMaterials ?? [];
    if (completionNotes && completionNotes.length > 5000 || issueDetails && issueDetails.length > 5000 ||
      issueReported && !issueDetails || !Array.isArray(additionalMaterials) ||
      additionalMaterials.length > MAX_POST_SERVICE_ADD_ON_UNITS || additionalMaterials.some((item) => typeof item !== 'string') ||
      arrivalTime && !/^(?:([01]\d|2[0-3]):[0-5]\d|(?:0?[1-9]|1[0-2]):[0-5]\d\s*(?:AM|PM))$/i.test(arrivalTime)) {
      throw new BadRequestException('Invalid work completion details');
    }
    // Spec bms/0039: the status follows the issue checkbox; a sent postServiceStatus is ignored.
    const complete = input.status === 'Completed' || booking.status === 'Completed';
    const existing = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id } });
    if (existing?.finalized) throw alreadyFinalized();
    const team = source.kind === 'team' ? source.submission : null;
    // A retry of the driver's own last save passes even with an old version (its reply was lost).
    if (team && existing && team.baseVersion !== existing.updatedAt.toISOString() && existing.lastEditedBy !== actor) {
      throw changedByOffice(await this.teamView(booking));
    }
    if (existing?.status === 'COMPLETED' && !complete) throw new ConflictException('Completed work cannot be reopened through this form');
    // Only the finalize route closes a record, so a save always leaves it open.
    const postServiceStatus = postServiceStatusOf({ issueReported, finalized: false });
    // Add-ons are priced from booking's catalog; ones the record already had keep their saved price.
    const addOns = await priceAddOns(
      additionalMaterials as string[],
      storedAddOns(existing?.addOnItems),
      () => this.bookings.protectiveMaterials(),
      source.kind === 'retry',
    );
    const commandId = existing?.confirmCommandId ?? (complete ? randomUUID() : null);
    const fields = {
      postServiceStatus, arrivalTime, additionalMaterials: addOns.items.map((item) => item.name),
      addOnItems: addOns.items, addOnTotal: addOns.total,
      issueReported, issueDetails, completionNotes,
      ...(source.kind !== 'retry' && { lastEditedBy: actor }),
      ...(team && { submittedBy: actor, submittedAt: team.submittedAt,
        reportedPaymentMethod: team.reportedPaymentMethod, reportedAddOnPayment: team.reportedAddOnPayment,
        reportedOdometerKm: team.reportedOdometerKm,
        reportedVmmsVehicleId: team.reportedVmmsVehicleId,
        reportedOdometerReceivedAt: team.reportedOdometerReceivedAt,
        flowDEligible: team.reportedVmmsVehicleId !== null,
        returnedAt: null, returnedBy: null, returnReason: null }),
    };
    const update = {
      ...fields,
      ...(complete && { confirmCommandId: commandId,
        bookingVersion: existing?.status === 'PENDING' ? existing.bookingVersion : booking.version }),
    };
    if (existing) {
      // Saved only if nobody changed or finalized the record since it was read above.
      const { count } = await this.prisma.workOutcome.updateMany({
        where: { bookingUuid: booking.id, updatedAt: existing.updatedAt, finalized: false }, data: update,
      });
      if (!count) {
        const now = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id }, select: { finalized: true } });
        if (now?.finalized) throw alreadyFinalized();
        if (team) throw changedByOffice(await this.teamView(booking));
        throw new ConflictException({ code: 'POST_SERVICE_CHANGED', message: 'This record changed while you were editing it. Reload it and try again.', current: await this.get(booking.id, source.kind === 'retry') });
      }
    } else {
      await this.prisma.workOutcome.upsert({ where: { bookingUuid: booking.id }, create: {
        bookingUuid: booking.id, bookingIdAlias: booking.bookingId, bookingNo: booking.bookingNo,
        client: booking.client, service: booking.service, serviceDate: booking.date,
        amountDue: booking.amount === null ? null : String(booking.amount),
        status: complete ? 'PENDING' : 'DRAFT', ...fields,
        confirmCommandId: commandId, bookingVersion: complete ? booking.version : null,
      }, update });
    }
    if (complete && existing?.status !== 'COMPLETED') {
      let outcome = await this.prisma.workOutcome.findUniqueOrThrow({ where: { bookingUuid: booking.id } });
      try {
        try {
          await this.bookings.command(booking.id, {
            commandId: outcome.confirmCommandId, expectedVersion: outcome.bookingVersion,
            kind: 'ConfirmWorkCompletion',
          });
        } catch (error) {
          if (!(error instanceof ConflictException)) throw error;
          const current = await this.bookings.get(booking.id);
          if (current.status !== 'Assigned') throw error;
          outcome = await this.prisma.workOutcome.update({ where: { bookingUuid: booking.id }, data: {
            confirmCommandId: randomUUID(), bookingVersion: current.version,
          } });
          await this.bookings.command(booking.id, {
            commandId: outcome.confirmCommandId, expectedVersion: outcome.bookingVersion,
            kind: 'ConfirmWorkCompletion',
          });
        }
      } catch (error) {
        await this.prisma.workOutcome.update({ where: { bookingUuid: booking.id }, data: {
          lastError: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown error',
        } });
        throw new ServiceUnavailableException('Work completion is pending Booking confirmation; retry');
      }
      await this.prisma.$transaction(async (tx) => {
        const done = await tx.workOutcome.update({ where: { bookingUuid: booking.id }, data: { status: 'COMPLETED', lastError: null } });
        await queueNotifications(tx, postServiceReadyNotices({ ...done, bookingUuid: booking.id }));
      });
    }
    return team ? this.teamView(await this.bookings.get(booking.id)) : this.get(booking.id, source.kind === 'retry');
  }
}
