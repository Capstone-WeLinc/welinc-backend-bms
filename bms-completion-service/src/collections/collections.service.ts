import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BookingClient } from '../booking-client.service';
import { DispatchClient } from '../dispatch-client.service';
import { queueNotifications } from '../notifications/notification-outbox';
import { collectionDecidedNotices, collectionSubmittedNotices, refundDecidedNotices, refundSubmittedNotices } from '../notifications/completion-notices';
import { salesDate, type SalesRange } from './sales-queries';

const METHODS = ['Cash', 'BDO', 'GCash', 'Xendit'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const money = (value: Prisma.Decimal | string | number) => `₱${Number(value).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cents = (value: Prisma.Decimal | string | number) => Math.round(Number(value) * 100);
const toCents = (value: string | number | null | undefined) => Math.round(Number(String(value ?? '').replace(/[^0-9.-]/g, '')) * 100) || 0;
/** The client's downpayment recorded on the booking counts as already paid against its balance. */
const downpaymentCents = (booking: { downpayment?: string | number | null }) => booking.downpayment == null ? 0 : cents(booking.downpayment);

function manilaDate(value: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function amount(value: unknown) {
  const text = String(value ?? '');
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0) throw new BadRequestException('Amount must be a positive peso value with at most two decimals');
  return new Prisma.Decimal(text);
}

/** Maps a booking's requested payment method onto a collection method, when it is clear. */
function suggestedMethod(value?: string | null) {
  const text = String(value ?? '').toLowerCase();
  if (/gcash/.test(text)) return 'GCash';
  if (/xendit/.test(text)) return 'Xendit';
  if (/\bbdo\b|bank/.test(text)) return 'BDO';
  if (/\bcod\b|cash/.test(text)) return 'Cash';
  return null;
}

/** A driver's reported method, when it is one Daily Sales accepts (spec bms/0022). */
export function reportedDraftMethod(value?: string | null) {
  return value && METHODS.includes(value) ? value : null;
}

export type CollectionDraft = {
  bookingUuid: string; bookingId: string; bookingNo: string; clientName: string; service: string;
  completedOn: string; amount: number; method: string | null; reference: string;
};

@Injectable()
export class CollectionsService {
  constructor(private readonly prisma: PrismaService, private readonly bookings: BookingClient, private readonly dispatch: DispatchClient) {}

  /**
   * Bookings whose trip is officially done: the work completion was confirmed and the required
   * Post-Service details (arrival time, and issue details when an issue was reported) are recorded.
   */
  private async completedBookingUuids(bookingUuids?: string[]) {
    const work = await this.prisma.workOutcome.findMany({
      where: { status: 'COMPLETED', arrivalTime: { not: null }, ...(bookingUuids && { bookingUuid: { in: bookingUuids } }) },
      select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true },
    });
    return new Set(work
      .filter((item) => item.arrivalTime?.trim() && (!item.issueReported || item.issueDetails?.trim()))
      .map((item) => item.bookingUuid));
  }

  /** Spec bms/0039: money is collected only for a record Customer Service finalized. Returns its add-on total. */
  private async ensureCollectionReady(bookingUuid: string) {
    const [work, readyBookingUuids] = await Promise.all([
      this.prisma.workOutcome.findUnique({
        where: { bookingUuid },
        select: { status: true, finalized: true, addOnTotal: true },
      }),
      this.dispatch.postServiceReadyBookingUuids(),
    ]);
    if (!work || work.status !== 'COMPLETED' || !work.finalized || !readyBookingUuids.includes(bookingUuid)) {
      throw new ConflictException('Finalize the Post-Service record before recording a collection');
    }
    return cents(work.addOnTotal);
  }

  async create(input: Record<string, unknown>, actor: string) {
    const idempotencyKey = String(input.idempotencyKey ?? '');
    if (!UUID.test(idempotencyKey)) throw new BadRequestException('idempotencyKey must be a UUID');
    const matches = (item: { bookingUuid: string; bookingIdAlias: string; amount: Prisma.Decimal; method: string; reference: string }) =>
      (String(input.bookingId) === item.bookingUuid || String(input.bookingId) === item.bookingIdAlias) &&
      cents(amount(input.amount)) === cents(item.amount) && String(input.method) === item.method && String(input.reference) === item.reference;
    const existing = await this.prisma.collection.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (!matches(existing)) throw new ConflictException('idempotencyKey was reused for different collection details');
      return existing;
    }
    const booking = await this.bookings.resolve(String(input.bookingId ?? ''));
    if (booking.status === 'Cancelled') throw new ConflictException('Cancelled booking requires payment review');
    const addOnCents = await this.ensureCollectionReady(booking.id);
    // The client owes the booking amount plus the add-ons recorded after the trip (spec bms/0039).
    const dueCents = booking.amount === null ? null : cents(booking.amount) + addOnCents;
    const collectedAt = input.collectedAt ? new Date(String(input.collectedAt)) : new Date();
    if (!Number.isFinite(collectedAt.getTime()) || collectedAt.getTime() > Date.now() + 300000) throw new BadRequestException('Invalid collectedAt');
    const method = String(input.method ?? '');
    if (!METHODS.includes(method)) throw new BadRequestException('Invalid payment method');
    const reference = String(input.reference ?? '').trim();
    if (!reference || reference.length > 100) throw new BadRequestException('Payment reference is required');
    const value = amount(input.amount);
    const fleet = await this.dispatch.snapshot(booking.id);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`booking:${booking.id}`}, 0))`;
        const duplicate = await tx.collection.findUnique({ where: { idempotencyKey } });
        if (duplicate) {
          if (!matches(duplicate)) throw new ConflictException('idempotencyKey was reused for different collection details');
          return duplicate;
        }
        const active = await tx.collection.findMany({
          where: { bookingUuid: booking.id, status: { in: ['PENDING', 'VERIFYING', 'VERIFIED'] } },
        });
        // A refund closes that money; it is not owed again, so refunds don't reopen the balance.
        const outstandingCents = active.reduce((sum, item) => sum + cents(item.amount), 0) + downpaymentCents(booking);
        if (dueCents !== null && outstandingCents + cents(value) > dueCents) {
          throw new ConflictException(outstandingCents >= dueCents
            ? 'Booking is already fully paid'
            : 'Collection exceeds the remaining booking balance');
        }
        const collection = await tx.collection.create({ data: {
          idempotencyKey, bookingUuid: booking.id, bookingIdAlias: booking.bookingId, bookingNo: booking.bookingNo,
          clientName: booking.client, ...fleet, amount: value, method, reference, collectedAt,
          businessDate: manilaDate(collectedAt), recordedBy: actor,
        } });
        await tx.approvalAuditEvent.create({ data: { itemType: 'collection', itemId: collection.id, actorId: actor, action: 'submitted' } });
        await queueNotifications(tx, collectionSubmittedNotices(collection));
        return collection;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const duplicate = await this.prisma.collection.findUnique({ where: { idempotencyKey } });
        if (duplicate && matches(duplicate)) return duplicate;
        throw new ConflictException('idempotencyKey was reused for different collection details');
      }
      throw error;
    }
  }

  /**
   * Bookings with money still to collect. Spec bms/0039: only once Customer Service finalized the
   * Post-Service record, and the amount owed includes the record's add-ons.
   */
  async eligibleBookings() {
    const [bookings, verified, finalizedWork, readyBookingUuids] = await Promise.all([
      this.bookings.list(),
      this.prisma.collection.findMany({ where: { status: 'VERIFIED' } }),
      this.prisma.workOutcome.findMany({
        where: { status: 'COMPLETED', finalized: true },
        select: { bookingUuid: true, addOnTotal: true },
      }),
      this.dispatch.postServiceReadyBookingUuids(),
    ]);
    const dispatchReady = new Set(readyBookingUuids);
    const addOnCents = new Map(finalizedWork.map((work) => [work.bookingUuid, cents(work.addOnTotal)]));
    // Collected money counts as paid even if part of it was later refunded: a refund closes that
    // amount, so a refunded booking does not come back to Daily Sales as "still to collect".
    const paidByBooking = new Map<string, number>();
    for (const collection of verified) {
      paidByBooking.set(collection.bookingUuid, (paidByBooking.get(collection.bookingUuid) ?? 0) + cents(collection.amount));
    }
    return bookings
      .filter((booking) => booking.status !== 'Cancelled' && dispatchReady.has(booking.id) && addOnCents.has(booking.id) &&
        (booking.amount === null || (paidByBooking.get(booking.id) ?? 0) + downpaymentCents(booking) < cents(booking.amount) + addOnCents.get(booking.id)!))
      .map((booking) => ({ ...booking, addOnTotal: (addOnCents.get(booking.id) ?? 0) / 100 }));
  }

  /**
   * Daily Sales rows generated from verified Post-Service records: bookings ready for collection that have
   * no collection awaiting approval, with their remaining balance. Nothing is stored until CS submits them.
   */
  async drafts(actor?: string): Promise<CollectionDraft[]> {
    const eligible = await this.eligibleBookings();
    if (!eligible.length) return [];
    const ids = eligible.map((booking) => booking.id);
    const [active, work] = await Promise.all([
      this.prisma.collection.findMany({ where: { bookingUuid: { in: ids }, status: { in: ['PENDING', 'VERIFYING', 'VERIFIED'] } } }),
      this.prisma.workOutcome.findMany({ where: { bookingUuid: { in: ids } }, select: { bookingUuid: true, finalizedAt: true, updatedAt: true, finalizedBy: true, reportedPaymentMethod: true } }),
    ]);
    // What the driver reported from the mobile app comes first, then the booking request (spec bms/0022).
    const reportedMethod = new Map(work.map((item) => [item.bookingUuid, item.reportedPaymentMethod]));
    const awaitingApproval = new Set(active.filter((item) => item.status !== 'VERIFIED').map((item) => item.bookingUuid));
    const completedOn = new Map(work.map((item) => [item.bookingUuid, manilaDate(item.finalizedAt ?? item.updatedAt)]));
    // A record belongs to the CS user who finalized its Post-Service (spec bms/0039); older records without one are shared.
    const verifiedBy = new Map(work.map((item) => [item.bookingUuid, item.finalizedBy]));
    return eligible
      .filter((booking) => booking.amount !== null && !awaitingApproval.has(booking.id) &&
        (!actor || !verifiedBy.get(booking.id) || verifiedBy.get(booking.id) === actor))
      .map((booking) => {
        // Refunded money stays settled; only money never collected is still to collect.
        const collected = active.filter((item) => item.bookingUuid === booking.id)
          .reduce((sum, item) => sum + cents(item.amount), 0);
        return {
          bookingUuid: booking.id, bookingId: booking.bookingId, bookingNo: booking.bookingNo,
          clientName: booking.client, service: booking.service,
          completedOn: completedOn.get(booking.id) ?? booking.date,
          amount: (cents(booking.amount!) + cents(booking.addOnTotal) - downpaymentCents(booking) - collected) / 100,
          method: reportedDraftMethod(reportedMethod.get(booking.id)) ?? suggestedMethod(booking.requestedPaymentMethod),
          reference: booking.bookingNo,
        };
      })
      .filter((row) => row.amount > 0)
      .sort((a, b) => b.completedOn.localeCompare(a.completedOn));
  }

  /**
   * Submits every Daily Sales draft as a pending collection for Admin approval. CS may set a method or
   * reference per booking; drafts without a valid method are left for CS to complete.
   */
  async submitDrafts(input: Record<string, unknown>, actor: string) {
    const overrides = new Map<string, { method?: unknown; reference?: unknown }>();
    for (const item of Array.isArray(input.items) ? input.items : []) {
      if (item && typeof item === 'object' && typeof (item as { bookingUuid?: unknown }).bookingUuid === 'string') {
        overrides.set((item as { bookingUuid: string }).bookingUuid, item as { method?: unknown; reference?: unknown });
      }
    }
    const submitted: string[] = [];
    const skipped: Array<{ bookingNo: string; reason: string }> = [];
    for (const draft of await this.drafts(actor)) {
      const override = overrides.get(draft.bookingUuid);
      const method = String(override?.method || draft.method || '');
      const reference = String(override?.reference ?? '').trim() || draft.reference;
      if (!METHODS.includes(method)) {
        skipped.push({ bookingNo: draft.bookingNo, reason: 'Choose a payment method' });
        continue;
      }
      try {
        // create() re-checks readiness and the remaining balance under the booking lock, so a double submit cannot add a duplicate.
        await this.create({
          idempotencyKey: randomUUID(), bookingId: draft.bookingUuid, amount: draft.amount.toFixed(2), method, reference,
        }, actor);
        submitted.push(draft.bookingNo);
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
        skipped.push({ bookingNo: draft.bookingNo, reason: error.message });
      }
    }
    if (!submitted.length && !skipped.length) throw new ConflictException('There are no records to submit');
    return { submitted: submitted.length, bookingNos: submitted, skipped };
  }

  /** The CS user's Daily Sales worklist: drafts to submit, plus their collections awaiting Admin approval. */
  async worklist(actor: string, admin: boolean) {
    const [ready, awaiting] = await Promise.all([
      this.drafts(admin ? undefined : actor),
      this.prisma.collection.findMany({
        where: { status: { in: ['PENDING', 'VERIFYING'] }, ...(admin ? {} : { recordedBy: actor }) },
        orderBy: { submittedAt: 'desc' },
      }),
    ]);
    // CS only sees collections for trips that are officially done with complete Post-Service details.
    const completed = admin ? null : await this.completedBookingUuids([...new Set(awaiting.map((item) => item.bookingUuid))]);
    return {
      ready,
      awaiting: awaiting.filter((item) => !completed || completed.has(item.bookingUuid)).map((item) => ({
        id: item.id, bookingId: item.bookingIdAlias, bookingNo: item.bookingNo, clientName: item.clientName,
        amount: Number(item.amount), method: item.method, reference: item.reference,
        submittedOn: manilaDate(item.submittedAt),
      })),
    };
  }

  pending() { return this.prisma.collection.findMany({ where: { status: { in: ['PENDING', 'VERIFYING'] } }, orderBy: { createdAt: 'desc' } }); }
  all() { return this.prisma.collection.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }); }
  pendingRefunds() { return this.prisma.refund.findMany({ where: { projectionState: 'PENDING' }, orderBy: { createdAt: 'desc' } }); }

  async requestRefund(collectionId: string, input: Record<string, unknown>, actor: string) {
    const collection = await this.prisma.collection.findUnique({ where: { id: collectionId } });
    if (!collection || collection.status !== 'VERIFIED') throw new ConflictException('Only verified collections can be refunded');
    const value = amount(input.amount);
    const reason = String(input.reason ?? '').trim();
    if (!reason || reason.length > 500) throw new BadRequestException('Refund reason is required');
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.refundRequest.findFirst({ where: { collectionId, status: 'Requested' } });
      if (existing) throw new ConflictException('A refund request is already pending for this payment');
      const [refunds, requests] = await Promise.all([
        tx.refund.findMany({ where: { collectionId } }),
        tx.refundRequest.findMany({ where: { collectionId, status: 'Requested' } }),
      ]);
      const reserved = refunds.reduce((sum, item) => sum + cents(item.amount), 0) + requests.reduce((sum, item) => sum + cents(item.amount), 0);
      if (reserved + cents(value) > cents(collection.amount)) throw new ConflictException('Refund exceeds the remaining collected amount');
      const request = await tx.refundRequest.create({ data: {
        collectionId, bookingUuid: collection.bookingUuid, bookingNo: collection.bookingNo,
        clientName: collection.clientName, amount: value, reason, requestedBy: actor,
      } });
      await tx.approvalAuditEvent.create({ data: { itemType: 'refund', itemId: request.id, actorId: actor, action: 'submitted', reason } });
      await queueNotifications(tx, refundSubmittedNotices(request));
      return request;
    });
  }

  /** Everything Admin decided (or the submitter withdrew), with who and when, for the Approvals History tab. */
  private async approvalHistory() {
    const [collections, refunds] = await Promise.all([
      this.prisma.collection.findMany({ where: { status: { in: ['VERIFIED', 'REJECTED', 'WITHDRAWN'] } }, orderBy: { submittedAt: 'desc' }, take: 500 }),
      this.prisma.refundRequest.findMany({ where: { status: { in: ['Approved', 'Refunded', 'Rejected', 'Withdrawn'] } }, orderBy: { decidedAt: 'desc' }, take: 500 }),
    ]);
    // A withdrawn collection keeps no "withdrawn by/at", so read it from its history.
    const withdrawnIds = collections.filter((item) => item.status === 'WITHDRAWN').map((item) => item.id);
    const withdrawals = withdrawnIds.length
      ? await this.prisma.approvalAuditEvent.findMany({ where: { itemType: 'collection', action: 'withdrawn', itemId: { in: withdrawnIds } } })
      : [];
    const withdrawnBy = new Map(withdrawals.map((event) => [event.itemId, event]));
    return { items: [
      ...collections.map((item) => {
        const withdrawn = withdrawnBy.get(item.id);
        const decidedBy = item.status === 'VERIFIED' ? item.verifiedBy : item.status === 'REJECTED' ? item.rejectedBy : withdrawn?.actorId ?? item.recordedBy;
        const decidedAt = item.status === 'VERIFIED' ? item.verifiedAt : item.status === 'REJECTED' ? item.rejectedAt : withdrawn?.createdAt;
        return {
          id: item.id, type: 'collection', subtype: null, bookingNo: item.bookingNo, client: item.clientName,
          summary: `${item.method} collection`, amount: Number(item.amount), submittedAt: item.submittedAt.toISOString(),
          submittedBy: item.recordedBy, status: item.status === 'VERIFIED' ? 'Verified' : item.status === 'REJECTED' ? 'Rejected' : 'Withdrawn',
          decisionReason: item.decisionReason, decidedBy: decidedBy ?? null, decidedAt: (decidedAt ?? item.submittedAt).toISOString(),
        };
      }),
      ...refunds.map((item) => ({
        id: item.id, type: 'refund', subtype: null, bookingNo: item.bookingNo, client: item.clientName,
        summary: `Refund: ${item.reason}`, amount: Number(item.amount), submittedAt: item.requestedAt.toISOString(),
        submittedBy: item.requestedBy, status: item.status, decisionReason: item.decisionReason,
        decidedBy: item.decidedBy, decidedAt: (item.decidedAt ?? item.requestedAt).toISOString(),
      })),
    ] };
  }

  async approvalItems(status?: string) {
    if (status?.toLowerCase() === 'history') return this.approvalHistory();
    const approvedOnly = status?.toLowerCase() === 'approved';
    const [collections, refunds] = await Promise.all([
      this.prisma.collection.findMany({
        where: { status: approvedOnly ? 'VERIFIED' : { in: ['PENDING', 'VERIFYING'] } },
        orderBy: approvedOnly ? { verifiedAt: 'desc' } : { createdAt: 'asc' },
      }),
      this.prisma.refundRequest.findMany({
        where: { status: approvedOnly ? { in: ['Approved', 'Refunded'] } : 'Requested' },
        orderBy: approvedOnly ? { decidedAt: 'desc' } : { requestedAt: 'asc' },
      }),
    ]);
    return { items: [
      ...collections.map((item) => ({ id: item.id, type: 'collection', subtype: null, bookingNo: item.bookingNo, client: item.clientName, summary: approvedOnly ? `${item.method} collection verified` : `${item.method} receipt to verify`, amount: Number(item.amount), submittedAt: item.submittedAt.toISOString(), submittedBy: item.recordedBy, status: approvedOnly ? 'Verified' : item.status, decisionReason: item.decisionReason })),
      ...refunds.map((item) => ({ id: item.id, type: 'refund', subtype: null, bookingNo: item.bookingNo, client: item.clientName, summary: `${approvedOnly ? 'Refund approved' : 'Refund requested'}: ${item.reason}`, amount: Number(item.amount), submittedAt: item.requestedAt.toISOString(), submittedBy: item.requestedBy, status: item.status, decisionReason: item.decisionReason })),
    ] };
  }

  async approvalMine(actor: string) {
    const [collections, refunds] = await Promise.all([
      this.prisma.collection.findMany({ where: { recordedBy: actor }, orderBy: { createdAt: 'desc' } }),
      this.prisma.refundRequest.findMany({ where: { requestedBy: actor }, orderBy: { requestedAt: 'desc' } }),
    ]);
    return { items: [
      ...collections.map((item) => ({ id: item.id, type: 'collection', subtype: null, method: item.method, bookingNo: item.bookingNo, client: item.clientName, summary: `${item.method} collection`, amount: Number(item.amount), submittedAt: item.submittedAt.toISOString(), submittedBy: item.recordedBy, status: item.status === 'PENDING' || item.status === 'VERIFYING' ? 'Pending' : item.status === 'VERIFIED' ? 'Verified' : item.status === 'WITHDRAWN' ? 'Withdrawn' : 'Rejected', decisionReason: item.decisionReason })),
      ...refunds.map((item) => ({ id: item.id, type: 'refund', subtype: null, bookingNo: item.bookingNo, client: item.clientName, summary: `Refund requested: ${item.reason}`, amount: Number(item.amount), submittedAt: item.requestedAt.toISOString(), submittedBy: item.requestedBy, status: item.status === 'Requested' ? 'Pending' : item.status, decisionReason: item.decisionReason })),
    ] };
  }

  async approvalDetail(type: string, id: string, actor: string, admin: boolean) {
    const item = type === 'collection'
      ? await this.prisma.collection.findUnique({ where: { id } })
      : await this.prisma.refundRequest.findUnique({ where: { id }, include: { collection: true } });
    if (!item) throw new NotFoundException('Approval item not found');
    const owner = type === 'collection' ? (item as { recordedBy: string }).recordedBy : (item as { requestedBy: string }).requestedBy;
    if (!admin && owner !== actor) throw new ForbiddenException('You can only view your own submissions');
    const audit = await this.prisma.approvalAuditEvent.findMany({ where: { itemType: type, itemId: id }, orderBy: { createdAt: 'asc' } });
    return { ...item, audit };
  }

  async decideApproval(type: string, id: string, actor: string, decision: 'approve' | 'reject', reason = '') {
    if (decision === 'reject' && !reason.trim()) throw new BadRequestException('A rejection reason is required');
    if (type === 'collection') {
      const current = await this.prisma.collection.findUnique({ where: { id } });
      if (!current || !['PENDING', 'VERIFYING'].includes(current.status)) throw new ConflictException('This approval item has already been decided');
      if (current.recordedBy === actor) throw new ConflictException('You cannot decide your own submission');
      if (decision === 'approve') {
        const verified = await this.verify(id, actor);
        return verified;
      }
      return this.prisma.$transaction(async (tx) => {
        const changed = await tx.collection.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', rejectedBy: actor, rejectedAt: new Date(), decisionReason: reason.trim() } });
        if (changed.count !== 1) throw new ConflictException('This approval item has already been decided');
        await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'rejected', reason: reason.trim() } });
        const rejected = await tx.collection.findUniqueOrThrow({ where: { id } });
        await queueNotifications(tx, collectionDecidedNotices(rejected));
        return rejected;
      });
    }
    const request = await this.prisma.refundRequest.findUnique({ where: { id } });
    if (!request || request.status !== 'Requested') throw new ConflictException('This approval item has already been decided');
    if (request.requestedBy === actor) throw new ConflictException('You cannot decide your own submission');
    if (decision === 'reject') return this.prisma.$transaction(async (tx) => {
      const changed = await tx.refundRequest.updateMany({ where: { id, status: 'Requested' }, data: { status: 'Rejected', decidedBy: actor, decidedAt: new Date(), decisionReason: reason.trim() } });
      if (changed.count !== 1) throw new ConflictException('This approval item has already been decided');
      await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'rejected', reason: reason.trim() } });
      const rejected = await tx.refundRequest.findUniqueOrThrow({ where: { id } });
      await queueNotifications(tx, refundDecidedNotices(rejected));
      return rejected;
    });
    const collection = await this.prisma.collection.findUnique({ where: { id: request.collectionId } });
    if (!collection || collection.status !== 'VERIFIED') throw new ConflictException('The linked collection is no longer verified');
    const now = new Date();
    const businessDate = manilaDate(now);
    const booking = await this.bookings.get(collection.bookingUuid);
    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`date:${businessDate}`}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`booking:${collection.bookingUuid}`}, 0))`;
      const current = await tx.refundRequest.findUnique({ where: { id } });
      if (!current || current.status !== 'Requested') throw new ConflictException('This approval item has already been decided');
      if (await tx.dailySubmission.findUnique({ where: { date: businessDate } })) throw new ConflictException('Sales for today were already submitted');
      const existingRefunds = await tx.refund.findMany({ where: { collectionId: collection.id } });
      if (existingRefunds.reduce((sum, item) => sum + cents(item.amount), 0) + cents(current.amount) > cents(collection.amount)) {
        throw new ConflictException('Refund exceeds the remaining collected amount');
      }
      const verified = await tx.collection.findMany({ where: { bookingUuid: collection.bookingUuid, status: 'VERIFIED' } });
      const allRefunds = await tx.refund.findMany({ where: { collectionId: { in: verified.map((item) => item.id) } } });
      const remaining = verified.reduce((sum, item) => sum + cents(item.amount), 0) - allRefunds.reduce((sum, item) => sum + cents(item.amount), 0) - cents(current.amount);
      const refund = await tx.refund.create({ data: {
        idempotencyKey: current.id, collectionId: collection.id, amount: current.amount, reason: current.reason,
        refundedAt: now, businessDate, approvedBy: actor, desiredPaymentHold: remaining > 0,
        paymentCommandId: randomUUID(), paymentExpectedVersion: booking.version,
      } });
      const changed = await tx.refundRequest.updateMany({ where: { id, status: 'Requested' }, data: {
        status: 'Approved', decidedBy: actor, decidedAt: now, refundId: refund.id,
      } });
      if (changed.count !== 1) throw new ConflictException('This approval item has already been decided');
      await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'approved' } });
      await queueNotifications(tx, refundDecidedNotices(await tx.refundRequest.findUniqueOrThrow({ where: { id } })));
      return refund;
    });
    const refund = await this.syncRefund(created);
    if (refund.projectionState === 'SYNCED') await this.prisma.refundRequest.update({ where: { id }, data: { status: 'Refunded' } });
    return this.prisma.refundRequest.findUniqueOrThrow({ where: { id } });
  }

  async changeApprovalStatus(type: string, id: string, actor: string, action: 'withdraw' | 'resubmit', input: Record<string, unknown> = {}) {
    if (type === 'collection') {
      const current = await this.prisma.collection.findUnique({ where: { id } });
      if (!current || current.recordedBy !== actor) throw new ForbiddenException('You can only change your own submissions');
      if (action === 'withdraw') return this.prisma.$transaction(async (tx) => {
        const changed = await tx.collection.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'WITHDRAWN' } });
        if (changed.count !== 1) throw new ConflictException('Only pending submissions can be withdrawn');
        await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'withdrawn' } });
        return tx.collection.findUniqueOrThrow({ where: { id } });
      });
      if (current.status !== 'REJECTED') throw new ConflictException('Only rejected submissions can be resubmitted');
      const method = String(input.method ?? current.method);
      const reference = String(input.reference ?? current.reference).trim();
      const value = input.amount === undefined ? current.amount : amount(input.amount);
      if (!METHODS.includes(method) || !reference || reference.length > 100) throw new BadRequestException('Valid payment method and reference are required');
      return this.prisma.$transaction(async (tx) => {
        const changed = await tx.collection.updateMany({ where: { id, status: 'REJECTED', recordedBy: actor }, data: {
          amount: value, method, reference, status: 'PENDING', submittedAt: new Date(), rejectedBy: null, rejectedAt: null, decisionReason: null,
        } });
        if (changed.count !== 1) throw new ConflictException('Only rejected submissions can be resubmitted');
        await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'resubmitted' } });
        const resubmitted = await tx.collection.findUniqueOrThrow({ where: { id } });
        await queueNotifications(tx, collectionSubmittedNotices(resubmitted));
        return resubmitted;
      });
    }
    const current = await this.prisma.refundRequest.findUnique({ where: { id } });
    if (!current || current.requestedBy !== actor) throw new ForbiddenException('You can only change your own submissions');
    if (action === 'resubmit') {
      if (current.status !== 'Rejected') throw new ConflictException('Only rejected submissions can be resubmitted');
      const value = input.amount === undefined ? current.amount : amount(input.amount);
      const reason = String(input.reason ?? current.reason).trim();
      if (!reason || reason.length > 500) throw new BadRequestException('Refund reason is required');
      return this.prisma.$transaction(async (tx) => {
        const changed = await tx.refundRequest.updateMany({ where: { id, requestedBy: actor, status: 'Rejected' }, data: {
          amount: value, reason, status: 'Requested', requestedAt: new Date(), decidedBy: null, decidedAt: null, decisionReason: null, refundId: null,
        } });
        if (changed.count !== 1) throw new ConflictException('Only rejected submissions can be resubmitted');
        await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'resubmitted', reason } });
        const resubmitted = await tx.refundRequest.findUniqueOrThrow({ where: { id } });
        await queueNotifications(tx, refundSubmittedNotices(resubmitted));
        return resubmitted;
      });
    }
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.refundRequest.updateMany({ where: { id, status: 'Requested' }, data: { status: 'Withdrawn', decidedBy: actor, decidedAt: new Date() } });
      if (changed.count !== 1) throw new ConflictException('Only pending submissions can be withdrawn');
      await tx.approvalAuditEvent.create({ data: { itemType: type, itemId: id, actorId: actor, action: 'withdrawn' } });
      return tx.refundRequest.findUniqueOrThrow({ where: { id } });
    });
  }

  async retryRefund(id: string) {
    if (!UUID.test(id)) throw new BadRequestException('Invalid refund ID');
    const refund = await this.prisma.refund.findUnique({ where: { id } });
    if (!refund) throw new NotFoundException('Refund not found');
    const synced = refund.projectionState === 'SYNCED' ? refund : await this.syncRefund(refund);
    if (synced.projectionState === 'SYNCED') await this.prisma.refundRequest.updateMany({ where: { refundId: id, status: 'Approved' }, data: { status: 'Refunded' } });
    return synced;
  }

  async verify(id: string, actor: string) {
    if (!UUID.test(id)) throw new BadRequestException('Invalid collection ID');
    let collection = await this.prisma.collection.findUnique({ where: { id } });
    if (!collection) throw new NotFoundException('Collection not found');
    if (collection.recordedBy === actor) throw new ConflictException('You cannot verify your own submission');
    if (collection.status === 'VERIFIED') return collection;
    if (!['PENDING', 'VERIFYING'].includes(collection.status)) throw new ConflictException('Collection cannot be verified');
    if (collection.status === 'PENDING') {
      const booking = await this.bookings.get(collection.bookingUuid);
      const lockDate = collection.businessDate;
      const lockBooking = collection.bookingUuid;
      collection = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`date:${lockDate}`}, 0))`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`booking:${lockBooking}`}, 0))`;
        const current = await tx.collection.findUniqueOrThrow({ where: { id } });
        if (current.status !== 'PENDING') return current;
        const reserved = await tx.collection.findMany({ where: { bookingUuid: current.bookingUuid, status: { in: ['VERIFIED', 'VERIFYING'] } } });
        // Refunds don't reopen the balance, so they aren't subtracted here either.
        const paidCents = reserved.reduce((sum, item) => sum + cents(item.amount), 0);
        if (booking.amount !== null && paidCents + cents(current.amount) > cents(booking.amount)) {
          throw new ConflictException('Collection exceeds the current booking amount');
        }
        return tx.collection.update({ where: { id }, data: {
          status: 'VERIFYING', verifiedBy: actor, verifiedAt: new Date(),
          paymentCommandId: randomUUID(), paymentExpectedVersion: booking.version,
        } });
      });
    }
    if (collection.status === 'VERIFIED') return collection;
    if (collection.status !== 'VERIFYING') throw new ConflictException('Collection cannot be verified');
    try {
      try {
        await this.bookings.command(collection.bookingUuid, {
          commandId: collection.paymentCommandId, expectedVersion: collection.paymentExpectedVersion,
          kind: 'SetPaymentHold', paymentHold: true,
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        const current = await this.bookings.get(collection.bookingUuid);
        if (current.status === 'Cancelled') throw error;
        collection = await this.prisma.collection.update({ where: { id }, data: {
          paymentCommandId: randomUUID(), paymentExpectedVersion: current.version,
        } });
        await this.bookings.command(collection.bookingUuid, {
          commandId: collection.paymentCommandId, expectedVersion: collection.paymentExpectedVersion,
          kind: 'SetPaymentHold', paymentHold: true,
        });
      }
    } catch (error) {
      await this.prisma.collection.update({ where: { id }, data: { projectionError: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown error' } });
      throw new ServiceUnavailableException('Collection is pending Booking confirmation; retry verification');
    }
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.collection.updateMany({ where: { id, status: 'VERIFYING' }, data: { status: 'VERIFIED', projectionError: null } });
      if (changed.count !== 1) throw new ConflictException('This collection has already been decided');
      await tx.approvalAuditEvent.create({ data: { itemType: 'collection', itemId: id, actorId: actor, action: 'verified' } });
      const verified = await tx.collection.findUniqueOrThrow({ where: { id } });
      await queueNotifications(tx, collectionDecidedNotices(verified));
      return verified;
    });
  }

  async reject(id: string, actor: string, reason = '') {
    const collection = await this.prisma.collection.findUnique({ where: { id } });
    if (!collection) throw new NotFoundException('Collection not found');
    if (collection.recordedBy === actor) throw new ConflictException('You cannot reject your own submission');
    if (collection.status !== 'PENDING') throw new ConflictException('Only pending collections can be rejected');
    const decisionReason = reason.trim() || 'Rejected by admin';
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.collection.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', rejectedBy: actor, rejectedAt: new Date(), decisionReason } });
      if (changed.count !== 1) throw new ConflictException('Collection has already been decided');
      await tx.approvalAuditEvent.create({ data: { itemType: 'collection', itemId: id, actorId: actor, action: 'rejected', reason: decisionReason } });
      const rejected = await tx.collection.findUniqueOrThrow({ where: { id } });
      await queueNotifications(tx, collectionDecidedNotices(rejected));
      return rejected;
    });
  }

  async refund(collectionId: string, input: Record<string, unknown>, actor: string) {
    const idempotencyKey = String(input.idempotencyKey ?? '');
    if (!UUID.test(idempotencyKey)) throw new BadRequestException('idempotencyKey must be a UUID');
    const previous = await this.prisma.refund.findUnique({ where: { idempotencyKey } });
    if (previous) {
      if (previous.collectionId !== collectionId || cents(previous.amount) !== cents(amount(input.amount)) || previous.reason !== String(input.reason ?? '').trim()) {
        throw new ConflictException('idempotencyKey was reused for different refund details');
      }
      return previous.projectionState === 'SYNCED' ? previous : this.syncRefund(previous);
    }
    const collection = await this.prisma.collection.findUnique({ where: { id: collectionId } });
    if (!collection || collection.status !== 'VERIFIED') throw new ConflictException('Only verified collections can be refunded');
    const value = amount(input.amount);
    const reason = String(input.reason ?? '').trim();
    if (!reason || reason.length > 500) throw new BadRequestException('Refund reason is required');
    const now = new Date();
    const businessDate = manilaDate(now);
    const booking = await this.bookings.get(collection.bookingUuid);
    const refund = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`date:${businessDate}`}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`booking:${collection.bookingUuid}`}, 0))`;
      const duplicate = await tx.refund.findUnique({ where: { idempotencyKey } });
      if (duplicate) {
        if (duplicate.collectionId !== collectionId || cents(duplicate.amount) !== cents(value) || duplicate.reason !== reason) {
          throw new ConflictException('idempotencyKey was reused for different refund details');
        }
        return duplicate;
      }
      if (await tx.dailySubmission.findUnique({ where: { date: businessDate } })) {
        throw new ConflictException('Sales for today were already submitted');
      }
      const existing = await tx.refund.findMany({ where: { collectionId } });
      if (existing.reduce((sum, item) => sum + cents(item.amount), 0) + cents(value) > cents(collection.amount)) {
        throw new ConflictException('Refund exceeds the remaining collected amount');
      }
      const verified = await tx.collection.findMany({ where: { bookingUuid: collection.bookingUuid, status: 'VERIFIED' } });
      const previousRefunds = await tx.refund.findMany({ where: { collectionId: { in: verified.map((item) => item.id) } } });
      const remaining = verified.reduce((sum, item) => sum + cents(item.amount), 0) - previousRefunds.reduce((sum, item) => sum + cents(item.amount), 0) - cents(value);
      const created = await tx.refund.create({ data: {
        idempotencyKey, collectionId, amount: value, reason, refundedAt: now, businessDate, approvedBy: actor,
        desiredPaymentHold: remaining > 0,
        paymentCommandId: randomUUID(), paymentExpectedVersion: booking.version,
      } });
      await tx.approvalAuditEvent.create({ data: { itemType: 'refund', itemId: created.id, actorId: actor, action: 'issued', reason } });
      return created;
    });
    return this.syncRefund(refund);
  }

  private async syncRefund(refund: { id: string; collectionId: string; paymentCommandId: string | null; paymentExpectedVersion: number | null; desiredPaymentHold: boolean }) {
    const collection = await this.prisma.collection.findUniqueOrThrow({ where: { id: refund.collectionId } });
    try {
      try {
        await this.bookings.command(collection.bookingUuid, {
          commandId: refund.paymentCommandId, expectedVersion: refund.paymentExpectedVersion,
          kind: 'SetPaymentHold', paymentHold: refund.desiredPaymentHold,
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        const current = await this.bookings.get(collection.bookingUuid);
        const verified = await this.prisma.collection.findMany({ where: { bookingUuid: collection.bookingUuid, status: 'VERIFIED' } });
        const refunds = await this.prisma.refund.findMany({ where: { collectionId: { in: verified.map((item) => item.id) } } });
        const remaining = verified.reduce((sum, item) => sum + cents(item.amount), 0) -
          refunds.reduce((sum, item) => sum + cents(item.amount), 0);
        refund = await this.prisma.refund.update({ where: { id: refund.id }, data: {
          paymentCommandId: randomUUID(), paymentExpectedVersion: current.version, desiredPaymentHold: remaining > 0,
        } });
        await this.bookings.command(collection.bookingUuid, {
          commandId: refund.paymentCommandId, expectedVersion: refund.paymentExpectedVersion,
          kind: 'SetPaymentHold', paymentHold: refund.desiredPaymentHold,
        });
      }
    } catch (error) {
      await this.prisma.refund.update({ where: { id: refund.id }, data: { projectionError: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown error' } });
      throw new ServiceUnavailableException('Refund is pending Booking confirmation; retry repair');
    }
    return this.prisma.refund.update({ where: { id: refund.id }, data: { projectionState: 'SYNCED', projectionError: null } });
  }

  async sales(submittedOnly = false, completedOnly = false) {
    return (await this.salesRows({}, completedOnly)).filter((row) => !submittedOnly || row.reportStatus === 'Submitted');
  }

  /** Spec bms/0043: the sales rows dated from..to (both included), in the whole list's order. */
  async salesRange(from: unknown, to: unknown, completedOnly = false) {
    return this.salesRows({ from: salesDate(from, 'from'), to: salesDate(to, 'to') }, completedOnly);
  }

  /** Spec bms/0043: one page of the sales list (CS Daily Sales), with the whole list's count. */
  async salesPage(offset: number, limit: number | 'all', completedOnly = false) {
    const rows = await this.salesRows({}, completedOnly);
    const items = rows.slice(offset, limit === 'all' ? undefined : offset + limit);
    return { items, total: rows.length, offset, limit };
  }

  /** Spec bms/0043: the Admin Sales Report's Yearly view, each month's trips and money counted in the database. */
  async salesYear(year: unknown) {
    if (typeof year !== 'string' || !/^\d{4}$/.test(year)) throw new BadRequestException('year must be four digits');
    const rows = await this.salesRows({ from: `${year}-01-01`, to: `${year}-12-31` }, false);
    const byMonth = new Map<string, Array<ReturnType<CollectionsService['saleRow']> | ReturnType<CollectionsService['dailySaleRow']>>>();
    for (const row of rows) { const month = row.date.slice(5, 7); byMonth.set(month, [...(byMonth.get(month) ?? []), row]); }
    const months = Array.from({ length: 12 }, (_, index) => {
      const month = String(index + 1).padStart(2, '0');
      const data = byMonth.get(month) ?? [];
      return { month, inHouse: data.filter((row) => row.type === 'Inhouse' && toCents(row.totalDailySales) >= 0).length,
        subcontract: data.filter((row) => row.type === 'Subcon' && toCents(row.totalDailySales) >= 0).length,
        cash: data.reduce((sum, row) => sum + toCents(row.cashPayment), 0) / 100,
        bdo: data.reduce((sum, row) => sum + toCents(row.bdoPayment), 0) / 100,
        gcash: data.reduce((sum, row) => sum + toCents(row.gcashPayment), 0) / 100,
        xendit: data.reduce((sum, row) => sum + toCents(row.xenditPayment), 0) / 100,
        totalSales: data.reduce((sum, row) => sum + toCents(row.totalDailySales), 0) / 100 };
    });
    const total = months.reduce((sum, row) => ({ inHouse: sum.inHouse + row.inHouse, subcontract: sum.subcontract + row.subcontract,
      cash: sum.cash + row.cash, bdo: sum.bdo + row.bdo, gcash: sum.gcash + row.gcash, xendit: sum.xendit + row.xendit,
      totalSales: sum.totalSales + row.totalSales }), { inHouse: 0, subcontract: 0, cash: 0, bdo: 0, gcash: 0, xendit: 0, totalSales: 0 });
    return { year, months, total };
  }

  /**
   * The sales rows (every one, or those dated in a range), newest date first: verified collections
   * newest first, then refunds newest first. A refund counts when its collection is verified (and
   * completed, with completedOnly), whatever that collection's own date.
   */
  private async salesRows(range: SalesRange, completedOnly: boolean) {
    const businessDate = range.from !== undefined || range.to !== undefined
      ? { ...(range.from !== undefined && { gte: range.from }), ...(range.to !== undefined && { lte: range.to }) } : undefined;
    let collections = await this.prisma.collection.findMany({ where: { status: 'VERIFIED', sourceKey: null, ...(businessDate && { businessDate }) }, orderBy: { collectedAt: 'desc' } });
    const refunds = await this.prisma.refund.findMany({ where: { projectionState: 'SYNCED', ...(businessDate && { businessDate }) }, orderBy: { refundedAt: 'desc' } });
    const transactions = await this.prisma.dailySalesTransaction.findMany({ where: businessDate ? { reportDate: businessDate } : undefined, orderBy: { finalizedAt: 'desc' } });
    const loaded = new Set(collections.map((item) => item.id));
    const elsewhere = [...new Set(refunds.map((item) => item.collectionId).filter((id) => !loaded.has(id)))];
    let originals = elsewhere.length ? await this.prisma.collection.findMany({ where: { id: { in: elsewhere }, status: 'VERIFIED', sourceKey: null } }) : [];
    if (completedOnly) {
      const completed = await this.completedBookingUuids([...new Set([...collections, ...originals].map((item) => item.bookingUuid))]);
      collections = collections.filter((item) => completed.has(item.bookingUuid));
      originals = originals.filter((item) => completed.has(item.bookingUuid));
    }
    const byId = new Map([...collections, ...originals].map((item) => [item.id, item]));
    // Collections now reach Admin only through the CS Submit step, so every verified one is a submitted sale.
    const rows = collections.map((item) => this.saleRow(item, cents(item.amount), true));
    for (const refund of refunds) {
      const original = byId.get(refund.collectionId);
      if (original) rows.push(this.saleRow(original, -cents(refund.amount), true, refund.id, refund.businessDate, refund.reason));
    }
    const reportDates = [...new Set(transactions.map((item) => item.reportDate))];
    const snapshots = reportDates.length ? await this.prisma.dailySalesReport.findMany({ where: { date: { in: reportDates } }, orderBy: [{ date: 'asc' }, { version: 'desc' }] }) : [];
    const submittedIds = new Set<string>();
    const latestSnapshotDate = new Set<string>();
    for (const report of snapshots) {
      if (latestSnapshotDate.has(report.date)) continue;
      latestSnapshotDate.add(report.date);
      if (Array.isArray(report.items)) for (const row of report.items) {
        if (row && typeof row === 'object' && 'id' in row && typeof row.id === 'string') submittedIds.add(row.id);
      }
    }
    rows.push(...transactions.map((item) => this.dailySaleRow(item, submittedIds.has(item.id))));
    return rows.sort((a, b) => b.date.localeCompare(a.date));
  }

  private dailySaleRow(item: {
    id: string; bookingId: string; bookingNo: string; clientName: string; reportDate: string; bookingAmount: unknown;
    addOnAmount: unknown; totalAmount: unknown; bookingMethod: string; addOnMethod: string | null; garage: string;
    deliveryType: string; plateNumber: string; assignedTeam: string; issueReported: boolean;
  }, submitted: boolean) {
    const bookingCents = cents(item.bookingAmount as number);
    const addOnCents = cents(item.addOnAmount as number);
    const total = money(Number(item.totalAmount));
    const methodAmount = (method: string) => money(((item.bookingMethod === method ? bookingCents : 0) + (item.addOnMethod === method ? addOnCents : 0)) / 100);
    return {
      id: item.id, bookingId: item.bookingId, bookingNo: item.bookingNo, clientName: item.clientName,
      date: item.reportDate, garage: item.garage, type: item.deliveryType, plateNumber: item.plateNumber, assignedTeam: item.assignedTeam,
      amount: total, sourceType: 'post-service', bookingAmount: money(Number(item.bookingAmount)), addOnAmount: money(Number(item.addOnAmount)),
      paymentRemarks: [item.issueReported ? 'Issue reported' : '', addOnCents > 0 && !item.addOnMethod ? 'Add-ons unpaid' : ''].filter(Boolean).join(' · '), cashPayment: methodAmount('Cash'),
      bdoPayment: methodAmount('BDO'), gcashPayment: methodAmount('GCash'), xenditPayment: methodAmount('Xendit'),
      totalDailySales: total, dateOfPayment: item.reportDate, traceNo: item.bookingNo, checkedBy: '', notedBy: '', approvedBy: '',
      status: submitted ? 'Submitted' : 'Draft', reportStatus: submitted ? 'Submitted' : 'Draft',
    };
  }

  private saleRow(item: { id: string; bookingIdAlias: string; bookingNo: string; clientName: string; method: string; reference: string; businessDate: string;
    garage: string; deliveryType: string; plateNumber: string; assignedTeam: string }, value: number, submitted: boolean, id = item.id, date = item.businessDate, remarks = '') {
    const formatted = money(value / 100);
    const zero = money(0);
    return {
      id, bookingId: item.bookingIdAlias, bookingNo: item.bookingNo, clientName: item.clientName,
      date, garage: item.garage, type: item.deliveryType, plateNumber: item.plateNumber, assignedTeam: item.assignedTeam,
      amount: formatted, sourceType: 'collection', paymentRemarks: remarks, cashPayment: item.method === 'Cash' ? formatted : zero,
      bdoPayment: item.method === 'BDO' ? formatted : zero, gcashPayment: item.method === 'GCash' ? formatted : zero,
      xenditPayment: item.method === 'Xendit' ? formatted : zero, totalDailySales: formatted,
      dateOfPayment: date, traceNo: item.reference, checkedBy: '', notedBy: '', approvedBy: '',
      status: submitted ? 'Submitted' : 'Draft', reportStatus: submitted ? 'Submitted' : 'Draft',
    };
  }

  /**
   * Spec bms/0033: the Admin dashboard's daily and monthly revenue, summed from this month's rows
   * only. Same rows as the sales list (verified collections, and refunds of verified collections,
   * on their own business date), leaving out cancelled bookings as the dashboard did.
   */
  async revenue(now = new Date()) {
    const today = manilaDate(now);
    const month = { gte: `${today.slice(0, 7)}-01`, lte: `${today.slice(0, 7)}-31` };
    const [collections, refunds] = await Promise.all([
      this.prisma.collection.findMany({ where: { status: 'VERIFIED', businessDate: month }, select: { id: true, bookingUuid: true, businessDate: true, amount: true } }),
      this.prisma.refund.findMany({ where: { projectionState: 'SYNCED', businessDate: month }, select: { collectionId: true, businessDate: true, amount: true } }),
    ]);
    // A refund's collection can be from an earlier month; it still has to be verified
    const originals = refunds.length ? await this.prisma.collection.findMany({
      where: { id: { in: [...new Set(refunds.map((item) => item.collectionId))] }, status: 'VERIFIED' }, select: { id: true, bookingUuid: true },
    }) : [];
    const bookingOf = new Map(originals.map((item) => [item.id, item.bookingUuid]));
    const rows = [
      ...collections.map((item) => ({ date: item.businessDate, bookingUuid: item.bookingUuid, value: cents(item.amount) })),
      ...refunds.filter((item) => bookingOf.has(item.collectionId))
        .map((item) => ({ date: item.businessDate, bookingUuid: bookingOf.get(item.collectionId)!, value: -cents(item.amount) })),
    ];
    const live = new Set((await this.bookings.byIds(rows.map((row) => row.bookingUuid)))
      .filter((booking) => booking.status !== 'Cancelled').map((booking) => booking.id));
    const total = (match: (date: string) => boolean) =>
      rows.filter((row) => live.has(row.bookingUuid) && match(row.date)).reduce((sum, row) => sum + row.value, 0) / 100;
    return { date: today, today: total((date) => date === today), month: total(() => true) };
  }

  async summary(date = manilaDate(new Date()), completedOnly = false) {
    const rows = await this.salesRows({ from: date, to: date }, completedOnly);
    const sum = (field: 'cashPayment' | 'bdoPayment' | 'gcashPayment' | 'xenditPayment' | 'totalDailySales') =>
      money(rows.reduce((total, item) => total + Math.round(Number(item[field].replace(/[^0-9.-]/g, '')) * 100), 0) / 100);
    return { date, totalInHouse: rows.filter((item) => item.type === 'Inhouse' && !item.totalDailySales.includes('₱-')).length,
      totalSubcontracted: rows.filter((item) => item.type === 'Subcon' && !item.totalDailySales.includes('₱-')).length, totalCash: sum('cashPayment'),
      totalBdo: sum('bdoPayment'), totalGcash: sum('gcashPayment'), totalXendit: sum('xenditPayment'), totalSales: sum('totalDailySales') };
  }

  async submit(date: string, actor: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Invalid date');
    const report = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`date:${date}`}, 0))`;
      const items = await this.salesRows({ from: date, to: date }, false);
      if (!items.length) throw new ConflictException('No sales transactions for this date');
      const summary = this.reportSummary(date, items);
      const latest = await tx.dailySalesReport.findFirst({ where: { date }, orderBy: { version: 'desc' }, select: { version: true } });
      const version = (latest?.version ?? 0) + 1;
      const submittedAt = new Date();
      const saved = await tx.dailySalesReport.create({ data: {
        date, version, submittedAt, submittedBy: actor,
        summary: summary as Prisma.InputJsonValue, items: items as unknown as Prisma.InputJsonValue,
      } });
      await tx.dailySubmission.upsert({
        where: { date }, create: { date, version, submittedAt, submittedBy: actor },
        update: { version, submittedAt, submittedBy: actor },
      });
      return saved;
    });
    return { date, version: report.version, submitted: true, total: (report.items as unknown[]).length, summary: report.summary, submittedAt: report.submittedAt };
  }

  private reportSummary(date: string, items: Array<{ type: string; cashPayment: string; bdoPayment: string; gcashPayment: string; xenditPayment: string; totalDailySales: string }>) {
    const sum = (field: 'cashPayment' | 'bdoPayment' | 'gcashPayment' | 'xenditPayment' | 'totalDailySales') =>
      money(items.reduce((total, item) => total + toCents(item[field]), 0) / 100);
    return {
      date,
      transactionCount: items.filter((item) => toCents(item.totalDailySales) >= 0).length,
      totalInHouse: items.filter((item) => item.type === 'Inhouse' && toCents(item.totalDailySales) >= 0).length,
      totalSubcontracted: items.filter((item) => item.type === 'Subcon' && toCents(item.totalDailySales) >= 0).length,
      totalCash: sum('cashPayment'), totalBdo: sum('bdoPayment'), totalGcash: sum('gcashPayment'),
      totalXendit: sum('xenditPayment'), totalSales: sum('totalDailySales'),
    };
  }

  async reportHistory(date?: string) {
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Invalid date');
    const [reports, legacy] = await Promise.all([
      this.prisma.dailySalesReport.findMany({ where: date ? { date } : undefined, orderBy: [{ date: 'desc' }, { version: 'desc' }] }),
      this.prisma.dailySubmission.findMany({ where: date ? { date } : undefined, orderBy: { date: 'desc' } }),
    ]);
    const coveredDates = new Set(reports.map((report) => report.date));
    const legacyRows = await Promise.all(legacy.filter((item) => !coveredDates.has(item.date)).map(async (item) => {
      const rawItems = await this.salesRows({ from: item.date, to: item.date }, false);
      const transactions = await this.prisma.dailySalesTransaction.findMany({ where: { reportDate: item.date, finalizedAt: { lte: item.submittedAt } }, select: { id: true } });
      const transactionIds = new Set(transactions.map((row) => row.id));
      const items = rawItems.filter((row) => row.sourceType !== 'post-service' || transactionIds.has(row.id));
      return { id: `legacy:${item.date}`, date: item.date, version: item.version, submittedAt: item.submittedAt,
        submittedBy: item.submittedBy, summary: this.reportSummary(item.date, items), transactionCount: items.length };
    }));
    return [...reports.map(({ id, date: reportDate, version, submittedAt, submittedBy, summary, items }) => ({
      id, date: reportDate, version, submittedAt, submittedBy, summary, transactionCount: Array.isArray(items) ? items.length : 0,
    })), ...legacyRows].sort((a, b) => b.date.localeCompare(a.date) || b.version - a.version);
  }

  async submittedReport(date: string, version?: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Invalid date');
    const versionNumber = version === undefined ? undefined : Number(version);
    if (versionNumber !== undefined && (!Number.isInteger(versionNumber) || versionNumber < 1)) throw new BadRequestException('Invalid report version');
    const report = versionNumber === undefined
      ? await this.prisma.dailySalesReport.findFirst({ where: { date }, orderBy: { version: 'desc' } })
      : await this.prisma.dailySalesReport.findUnique({ where: { date_version: { date, version: versionNumber } } });
    if (report) return report;
    const legacy = await this.prisma.dailySubmission.findUnique({ where: { date } });
    if (!legacy || (versionNumber !== undefined && versionNumber !== legacy.version)) throw new NotFoundException('Submitted Daily Sales Report not found');
    const rawItems = await this.salesRows({ from: date, to: date }, false);
    const transactions = await this.prisma.dailySalesTransaction.findMany({ where: { reportDate: date, finalizedAt: { lte: legacy.submittedAt } }, select: { id: true } });
    const transactionIds = new Set(transactions.map((row) => row.id));
    const items = rawItems.filter((row) => row.sourceType !== 'post-service' || transactionIds.has(row.id));
    return { id: `legacy:${date}`, date, version: legacy.version, submittedAt: legacy.submittedAt, submittedBy: legacy.submittedBy,
      summary: this.reportSummary(date, items), items };
  }
}
