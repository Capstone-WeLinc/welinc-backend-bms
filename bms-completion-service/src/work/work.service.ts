import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { BookingClient, BookingRecord } from '../booking-client.service';
import { DispatchClient } from '../dispatch-client.service';
import { queueNotifications } from '../notifications/notification-outbox';
import { postServiceReadyNotices } from '../notifications/completion-notices';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The mobile app's payment choices, as the web's Daily Sales names them (spec bms/0022). */
const REPORTED_PAYMENT: Record<string, string> = { CASH: 'Cash', BANK_TRANSFER: 'BDO', GCASH: 'GCash', XENDIT: 'Xendit' };
const REPORTED_ADD_ON_PAYMENT: Record<string, string> = { ...REPORTED_PAYMENT, COD: 'Cash', UNPAID: 'Unpaid' };

/** What a driver's form adds to a save, besides the shared post-service fields. */
type TeamSubmission = {
  baseVersion: string | null; submittedAt: Date | null;
  reportedPaymentMethod: string | null; reportedAddOnPayment: string | null;
};

/**
 * Who is saving. `web`: Customer Support or Admin on the Post-Service page. `team`: the assigned
 * driver from the mobile app. `retry`: Admin re-sending a stuck completion; it changes no owner.
 */
type SaveSource = { kind: 'web' } | { kind: 'retry' } | { kind: 'team'; submission: TeamSubmission };

const changedByOffice = (current: unknown) => new ConflictException({
  code: 'POST_SERVICE_CHANGED', message: 'The office updated this record. Check it and submit again if needed.', current,
});

function optionalText(value: unknown, name: string, max: number): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > max) throw new BadRequestException(`Invalid ${name}`);
  return value.trim() || null;
}

/** Spec bms/0038: GET /post-service/page. */
export interface PostServicePageQuery {
  rules: 'admin' | 'cs';
  tab?: 'All' | 'Completed' | 'Pending Review' | 'Finalized' | 'Issue Reported';
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page: number;
  pageSize: number | 'all';
}

@Injectable()
export class WorkService {
  constructor(private readonly prisma: PrismaService, private readonly bookings: BookingClient, private readonly dispatch: DispatchClient) {}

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

  private async format(booking: BookingRecord) {
    return (await this.formatMany([booking]))[0];
  }

  /**
   * Spec bms/0038: post-service rows for many bookings with three queries (work outcomes, verified
   * collections in creation order, their synced refunds) instead of two or three per booking.
   */
  private async formatMany(bookings: BookingRecord[]) {
    if (!bookings.length) return [];
    const ids = bookings.map((booking) => booking.id);
    const [outcomes, collections] = await Promise.all([
      this.prisma.workOutcome.findMany({ where: { bookingUuid: { in: ids } } }),
      this.prisma.collection.findMany({ where: { bookingUuid: { in: ids }, status: 'VERIFIED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ]);
    const refunds = collections.length ? await this.prisma.refund.findMany({
      where: { collectionId: { in: collections.map((item) => item.id) }, projectionState: 'SYNCED' },
    }) : [];
    const outcomeBy = new Map(outcomes.map((outcome) => [outcome.bookingUuid, outcome]));
    const collectionsBy = new Map<string, typeof collections>();
    for (const item of collections) collectionsBy.set(item.bookingUuid, [...(collectionsBy.get(item.bookingUuid) ?? []), item]);
    return bookings.map((booking) => {
      const own = collectionsBy.get(booking.id) ?? [];
      const ownIds = new Set(own.map((item) => item.id));
      return this.formatRow(booking, outcomeBy.get(booking.id) ?? null, own, refunds.filter((item) => ownIds.has(item.collectionId)));
    });
  }

  private formatRow(
    booking: BookingRecord,
    outcome: { postServiceStatus: string; arrivalTime: string | null; additionalMaterials: string[]; issueReported: boolean; issueDetails: string | null; completionNotes: string | null; finalizedAt: Date | null; finalizedBy: string | null } | null,
    collections: { amount: unknown; method: string }[],
    refunds: { amount: unknown }[],
  ) {
    const paid = collections.reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0) -
      refunds.reduce((sum, item) => sum + Math.round(Number(item.amount) * 100), 0);
    const due = booking.amount === null ? null : Math.round(Number(booking.amount) * 100);
    const downpayment = booking.downpayment == null ? 0 : Math.round(Number(booking.downpayment) * 100);
    const settled = paid + downpayment;
    return {
      bookingId: booking.bookingId, bookingNo: booking.bookingNo, client: booking.client,
      service: booking.service, date: booking.date, status: booking.status,
      amount: booking.amount === null ? null : Number(booking.amount),
      paymentStatus: settled === 0 ? 'Pending' : due !== null && settled >= due ? 'Paid' : 'Partial',
      amountPaid: paid / 100, downpayment: downpayment / 100,
      remainingBalance: due === null ? null : Math.max(0, due - settled) / 100, paymentMethod: collections.at(-1)?.method ?? null,
      protectiveMaterials: booking.protectiveMaterials,
      postServiceStatus: outcome?.postServiceStatus ?? 'Pending Review',
      arrivalTime: outcome?.arrivalTime ?? null, additionalMaterials: outcome?.additionalMaterials ?? [],
      issueReported: outcome?.issueReported ?? false, issueDetails: outcome?.issueDetails ?? null,
      completionNotes: outcome?.completionNotes ?? null, finalizedAt: outcome?.finalizedAt ?? null,
      finalizedBy: outcome?.finalizedBy ?? null,
    };
  }

  async list() {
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
    ));
  }

  /**
   * Spec bms/0038: one page of the Admin or CS Post-Service list, with its tab, search and date
   * filters and its four counts, done on the server with each page's own rules (rules=admin|cs).
   * The list is the same as list(): ready in dispatch, report submitted, not cancelled, newest
   * booking first. Only the summaries needed to filter are read for every record; full rows are
   * built for the page shown (or every filtered row, for "All rows" and exports).
   */
  async page(query: PostServicePageQuery) {
    const submittedWork = (await this.prisma.workOutcome.findMany({
      where: { status: 'COMPLETED', arrivalTime: { not: null } },
      select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true, postServiceStatus: true },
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
        return { ...summary, postServiceStatus: work.postServiceStatus, issueReported: work.issueReported };
      });

    const cs = query.rules === 'cs';
    // The CS page's status (getCustomerServiceStatus in CsPostService.tsx)
    const csStatus = (row: (typeof rows)[number]) => (row.issueReported ? 'Issue Reported'
      : row.postServiceStatus === 'Finalized' ? 'Finalized'
        : row.status === 'Completed' ? 'Completed' : row.postServiceStatus || 'Pending Review');
    const pending = (row: (typeof rows)[number]) => (cs ? csStatus(row) === 'Pending Review' : !row.postServiceStatus || row.postServiceStatus === 'Pending Review');
    const finalized = (row: (typeof rows)[number]) => (cs ? csStatus(row) : row.postServiceStatus) === 'Finalized';
    const counts = {
      total: rows.length,
      pendingReview: rows.filter(pending).length,
      finalized: rows.filter(finalized).length,
      issues: rows.filter((row) => row.issueReported === true).length,
    };

    // Admin searches the text as typed; CS trims it first
    const search = (cs ? (query.search ?? '').trim() : query.search ?? '').toLowerCase();
    const filtered = rows.filter((row) => {
      const matchSearch = (cs && !search) || String(row.bookingNo ?? '').toLowerCase().includes(search) || row.client.toLowerCase().includes(search);
      const tab = query.tab ?? 'All';
      const matchTab = tab === 'All'
        || (tab === 'Completed' && row.status === 'Completed')
        || (tab === 'Pending Review' && (cs ? csStatus(row) === 'Pending Review' : row.postServiceStatus === 'Pending Review'))
        || (tab === 'Finalized' && finalized(row))
        || (tab === 'Issue Reported' && row.issueReported === true);
      const day = String(row.date || '').slice(0, 10);
      const matchDate = (!query.dateFrom || day >= query.dateFrom) && (!query.dateTo || day <= query.dateTo);
      return matchSearch && matchTab && matchDate;
    });

    const size = query.pageSize === 'all' ? Math.max(1, filtered.length) : query.pageSize;
    const totalPages = Math.max(1, Math.ceil(filtered.length / size));
    const page = Math.min(Math.max(1, query.page), totalPages);
    const shown = filtered.slice((page - 1) * size, page * size);
    const full = new Map((await this.bookings.byIds(shown.map((row) => row.id))).map((booking) => [booking.id, booking]));
    const items = await this.formatMany(shown.map((row) => full.get(row.id)).filter((booking): booking is BookingRecord => Boolean(booking)));
    return { items, total: filtered.length, page, pageSize: query.pageSize, counts };
  }

  /**
   * Spec bms/0033: the post-service figures the Admin and CS dashboards show, without loading every
   * booking. Only work not yet finalized can be "to verify" or an open issue, so only those outcomes
   * are read, then checked the way the post-service list checks them (details recorded, ready in
   * dispatch, booking not cancelled). The statuses follow the page's `getCustomerServiceStatus`.
   */
  async dashboard() {
    const open = (await this.prisma.workOutcome.findMany({
      where: { status: 'COMPLETED', arrivalTime: { not: null }, postServiceStatus: { not: 'Finalized' } },
      select: { bookingUuid: true, arrivalTime: true, issueReported: true, issueDetails: true, postServiceStatus: true },
    })).filter((work) => work.arrivalTime?.trim() && (!work.issueReported || work.issueDetails?.trim()));
    if (!open.length) return { toVerify: 0, issues: 0 };
    const ids = open.map((work) => work.bookingUuid);
    const [readyUuids, bookings] = await Promise.all([this.dispatch.postServiceReadyBookingUuids(ids), this.bookings.byIds(ids)]);
    const ready = new Set(readyUuids);
    const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
    const shown = open.filter((work) => ready.has(work.bookingUuid) && bookingById.has(work.bookingUuid) && !this.isCancelled(bookingById.get(work.bookingUuid)!));
    return {
      issues: shown.filter((work) => work.issueReported).length,
      toVerify: shown.filter((work) => !work.issueReported && bookingById.get(work.bookingUuid)!.status !== 'Completed'
        && (work.postServiceStatus || 'Pending Review') === 'Pending Review').length,
    };
  }

  async get(id: string) {
    const booking = await this.bookings.resolve(id);
    this.ensureNotCancelled(booking);
    await this.ensurePostServiceReady(booking.id);
    return this.format(booking);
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

  async upsert(id: string, input: Record<string, unknown>, actor: string) {
    if (['paymentStatus', 'paymentMethod', 'amountPaid'].some((field) => input[field] !== undefined)) {
      throw new BadRequestException('Work completion cannot record a payment; use Collections');
    }
    return this.save(id, input, actor, { kind: 'web' });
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
          finalized: outcome?.postServiceStatus === 'Finalized',
          version: outcome?.updatedAt.toISOString() ?? null,
        };
      }),
    };
  }

  /** The record as the driver's app sees it: the web's view, the driver's report, the lock and the version. */
  private async teamView(booking: BookingRecord) {
    const [base, outcome] = await Promise.all([
      this.format(booking),
      this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id } }),
    ]);
    return {
      ...base, bookingUuid: booking.id,
      reportedPaymentMethod: outcome?.reportedPaymentMethod ?? null,
      reportedAddOnPayment: outcome?.reportedAddOnPayment ?? null,
      submittedAt: outcome?.submittedAt?.toISOString() ?? null,
      postServiceLocked: outcome?.postServiceStatus === 'Finalized',
      version: outcome?.updatedAt.toISOString() ?? null,
    };
  }

  /**
   * A driver's post-service form from the mobile app (spec bms/0022). Only the assigned driver may
   * send it. It never makes the driver the finalizer, and it is refused when the office finalized
   * the record or changed it after the copy the phone was editing.
   */
  async submitFromTeam(bookingUuid: string, body: Record<string, unknown>, actor: string) {
    if (!UUID.test(bookingUuid)) throw new BadRequestException('Invalid booking ID');
    if (!(await this.dispatch.driverBookingUuids(actor)).includes(bookingUuid)) {
      throw new ForbiddenException("This job order isn't assigned to you as driver");
    }
    const addOns = body.addOns ?? [];
    if (!Array.isArray(addOns) || addOns.length > 50 || addOns.some((item) => typeof item !== 'string' || !item.trim() || item.length > 150)) {
      throw new BadRequestException('Invalid add-ons');
    }
    if (body.serviceCompleted !== undefined && typeof body.serviceCompleted !== 'boolean' ||
      body.issueReported !== undefined && typeof body.issueReported !== 'boolean') {
      throw new BadRequestException('Invalid work completion details');
    }
    const paymentMethod = body.paymentMethod == null ? null : REPORTED_PAYMENT[String(body.paymentMethod)];
    const addOnPayment = body.addOnPayment == null ? null : REPORTED_ADD_ON_PAYMENT[String(body.addOnPayment)];
    if (paymentMethod === undefined || addOnPayment === undefined) throw new BadRequestException('Invalid payment method');
    const submittedAt = body.submittedAt == null ? null : new Date(String(body.submittedAt));
    if (submittedAt && !Number.isFinite(submittedAt.getTime())) throw new BadRequestException('Invalid submission time');
    if (body.baseVersion != null && typeof body.baseVersion !== 'string') throw new BadRequestException('Invalid version');
    const issueReported = body.issueReported === true;
    const done = body.serviceCompleted === true || issueReported;
    return this.save(bookingUuid, {
      ...(done && { status: 'Completed' }),
      postServiceStatus: done ? 'Completed' : 'Pending Review',
      arrivalTime: optionalText(body.arrivalTime, 'arrival time', 20),
      additionalMaterials: (addOns as string[]).map((item) => item.trim()),
      completionNotes: optionalText(body.completionNotes, 'completion notes', 5000),
      issueReported,
      issueDetails: optionalText(body.issueDetails, 'issue details', 5000),
    }, actor, { kind: 'team', submission: {
      baseVersion: (body.baseVersion as string | null | undefined) ?? null, submittedAt,
      reportedPaymentMethod: paymentMethod, reportedAddOnPayment: addOnPayment,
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
      issueReported && !issueDetails || !Array.isArray(additionalMaterials) || additionalMaterials.some((item) => typeof item !== 'string') ||
      arrivalTime && !/^(?:([01]\d|2[0-3]):[0-5]\d|(?:0?[1-9]|1[0-2]):[0-5]\d\s*(?:AM|PM))$/i.test(arrivalTime)) {
      throw new BadRequestException('Invalid work completion details');
    }
    const complete = input.status === 'Completed' || input.postServiceStatus === 'Completed' || input.postServiceStatus === 'Issue Reported' || booking.status === 'Completed';
    const existing = await this.prisma.workOutcome.findUnique({ where: { bookingUuid: booking.id } });
    const team = source.kind === 'team' ? source.submission : null;
    if (team && existing) {
      if (existing.postServiceStatus === 'Finalized') {
        throw new ConflictException({ code: 'POST_SERVICE_FINALIZED', message: 'Finalized by office' });
      }
      // A retry of the driver's own last save passes even with an old version (its reply was lost).
      if (team.baseVersion !== existing.updatedAt.toISOString() && existing.lastEditedBy !== actor) {
        throw changedByOffice(await this.teamView(booking));
      }
    }
    if (existing?.status === 'COMPLETED' && !complete) throw new ConflictException('Completed work cannot be reopened through this form');
    const requestedPostServiceStatus = String(input.postServiceStatus ?? 'Pending Review');
    const postServiceStatus = issueReported
      ? 'Issue Reported'
      : requestedPostServiceStatus === 'Finalized' || existing?.postServiceStatus === 'Finalized'
        ? 'Finalized'
        : complete
          ? 'Completed'
          : requestedPostServiceStatus;
    const commandId = existing?.confirmCommandId ?? (complete ? randomUUID() : null);
    // Only the web save makes someone the finalizer; Daily Sales drafts belong to that person
    // (spec bms/0022). A driver's form or an Admin retry leaves it as it was.
    const finalizes = complete && source.kind === 'web';
    const fields = {
      postServiceStatus, arrivalTime, additionalMaterials: additionalMaterials as string[],
      issueReported, issueDetails, completionNotes,
      ...(source.kind !== 'retry' && { lastEditedBy: actor }),
      ...(team && { submittedBy: actor, submittedAt: team.submittedAt,
        reportedPaymentMethod: team.reportedPaymentMethod, reportedAddOnPayment: team.reportedAddOnPayment }),
    };
    const update = {
      ...fields,
      ...(complete && { confirmCommandId: commandId,
        bookingVersion: existing?.status === 'PENDING' ? existing.bookingVersion : booking.version }),
      ...(finalizes && { finalizedBy: actor, finalizedAt: new Date() }),
    };
    if (team && existing) {
      // Saved only if nobody changed the record since it was read above.
      const { count } = await this.prisma.workOutcome.updateMany({
        where: { bookingUuid: booking.id, updatedAt: existing.updatedAt }, data: update,
      });
      if (!count) throw changedByOffice(await this.teamView(booking));
    } else {
      await this.prisma.workOutcome.upsert({ where: { bookingUuid: booking.id }, create: {
        bookingUuid: booking.id, bookingIdAlias: booking.bookingId, bookingNo: booking.bookingNo,
        client: booking.client, service: booking.service, serviceDate: booking.date,
        amountDue: booking.amount === null ? null : String(booking.amount),
        status: complete ? 'PENDING' : 'DRAFT', ...fields,
        finalizedBy: finalizes ? actor : null, finalizedAt: finalizes ? new Date() : null,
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
    return team ? this.teamView(await this.bookings.get(booking.id)) : this.get(booking.id);
  }
}
