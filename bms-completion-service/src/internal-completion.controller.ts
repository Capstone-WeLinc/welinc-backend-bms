import { BadRequestException, Body, Controller, Get, Headers, Param, Post, Query, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { PrismaService } from './prisma.service';
import { CollectionsService } from './collections/collections.service';

@Controller('internal/completion')
export class InternalCompletionController {
  constructor(private readonly prisma: PrismaService, private readonly collections: CollectionsService) {}
  private authenticate(key: string) {
    const expected = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!expected || expected.length < 32 || !key || Buffer.byteLength(key) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(key), Buffer.from(expected))) throw new UnauthorizedException();
  }
  @Get('approvals')
  approvals(@Headers('x-bms-service-key') key: string, @Query('status') status?: string) { this.authenticate(key); return this.collections.approvalItems(status); }
  @Get('approvals/mine')
  mine(@Headers('x-bms-service-key') key: string, @Query('actor') actor: string) { this.authenticate(key); return this.collections.approvalMine(actor); }
  @Get('approvals/:type/:id')
  approvalDetail(@Headers('x-bms-service-key') key: string, @Param('type') type: string, @Param('id') id: string, @Query('actor') actor: string, @Query('admin') admin: string) {
    this.authenticate(key); return this.collections.approvalDetail(type, id, actor, admin === 'true');
  }
  @Post('approvals/:type/:id/:action')
  decideOrChange(@Headers('x-bms-service-key') key: string, @Param('type') type: string, @Param('id') id: string, @Param('action') action: string, @Body() body: { actor: string; reason?: string; input?: Record<string, unknown> }) {
    this.authenticate(key);
    if (action === 'approve' || action === 'reject') return this.collections.decideApproval(type, id, body.actor, action, body.reason ?? '');
    if (action === 'withdraw' || action === 'resubmit') return this.collections.changeApprovalStatus(type, id, body.actor, action, body.input ?? {});
    throw new UnauthorizedException();
  }
  @Post('approvals/cancel-booking/:eventId')
  async cancelBooking(@Headers('x-bms-service-key') key: string, @Param('eventId') eventId: string, @Body() body: Record<string, unknown>) {
    this.authenticate(key);
    const existing = await this.prisma.approvalEventReceipt.findUnique({ where: { eventId } });
    if (existing) return { duplicate: true };
    const bookingUuid = String(body.bookingUuid ?? '');
    return this.prisma.$transaction(async (tx) => {
      await tx.approvalEventReceipt.create({ data: { eventId } });
      const actor = String(body.decidedBy ?? body.requestedBy);
      const collectionRows = await tx.collection.findMany({ where: { bookingUuid, status: { in: ['PENDING', 'VERIFYING'] } }, select: { id: true } });
      await tx.collection.updateMany({ where: { bookingUuid, status: { in: ['PENDING', 'VERIFYING'] } }, data: { status: 'WITHDRAWN' } });
      const refundRows = await tx.refundRequest.findMany({ where: { bookingUuid, status: 'Requested' }, select: { id: true } });
      await tx.refundRequest.updateMany({ where: { bookingUuid, status: 'Requested' }, data: { status: 'Withdrawn', decidedBy: actor, decidedAt: new Date(), decisionReason: 'Booking cancelled' } });
      for (const item of collectionRows) await tx.approvalAuditEvent.create({ data: { itemType: 'collection', itemId: item.id, actorId: actor, action: 'withdrawn', reason: 'Booking cancelled' } });
      for (const item of refundRows) await tx.approvalAuditEvent.create({ data: { itemType: 'refund', itemId: item.id, actorId: actor, action: 'withdrawn', reason: 'Booking cancelled' } });
      const verified = await tx.collection.findMany({ where: { bookingUuid, status: 'VERIFIED' } });
      let refundRequestsCreated = 0;
      for (const collection of verified) {
        const refunds = await tx.refund.findMany({ where: { collectionId: collection.id } });
        const pending = await tx.refundRequest.findMany({ where: { collectionId: collection.id, status: 'Requested' } });
        const remainingCents = Math.round(Number(collection.amount) * 100) - refunds.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0) - pending.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
        if (remainingCents <= 0) continue;
        const refundRequest = await tx.refundRequest.create({ data: {
          collectionId: collection.id, bookingUuid, bookingNo: collection.bookingNo, clientName: collection.clientName,
          amount: (remainingCents / 100).toFixed(2), reason: 'Booking cancelled; refund for verified payment',
          requestedBy: actor,
        } });
        await tx.approvalAuditEvent.create({ data: { itemType: 'refund', itemId: refundRequest.id, actorId: actor, action: 'submitted', reason: refundRequest.reason } });
        refundRequestsCreated += 1;
      }
      return { withdrawn: true, refundRequestsCreated };
    });
  }
  /**
   * Spec bms/0045, the demo seed: which of these bookings have a work record, payment or refund someone
   * edited or made in the app (every payment decision leaves an audit event), so the seed leaves
   * their bookings alone.
   */
  @Post('demo-edited')
  async demoEdited(@Body() body: { bookingUuids?: unknown }, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const ids = body?.bookingUuids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    const where = { bookingUuid: { in: ids as string[] } };
    const [work, collections, requests, seeded] = await Promise.all([
      this.prisma.workOutcome.findMany({ where, select: { bookingUuid: true, createdAt: true, updatedAt: true } }),
      this.prisma.collection.findMany({ where, select: { id: true, bookingUuid: true } }),
      this.prisma.refundRequest.findMany({ where, select: { id: true, bookingUuid: true } }),
      this.prisma.demoSeedRecord.findMany({ where, select: { tableName: true, recordId: true } }),
    ]);
    const refunds = await this.prisma.refund.findMany({ where: { collectionId: { in: collections.map((row) => row.id) } }, select: { id: true, collectionId: true } });
    const bookingOf = new Map([...collections, ...requests].map((row) => [row.id, row.bookingUuid]));
    for (const row of refunds) bookingOf.set(row.id, bookingOf.get(row.collectionId)!);
    const audits = await this.prisma.approvalAuditEvent.findMany({ where: { itemId: { in: [...bookingOf.keys()] } }, select: { id: true, itemId: true } });
    const owned = new Set(seeded.map((row) => `${row.tableName}:${row.recordId}`));
    return { bookingUuids: [...new Set([
      ...work.filter((row) => !owned.has(`work_outcomes:${row.bookingUuid}`) || row.updatedAt.getTime() !== row.createdAt.getTime()).map((row) => row.bookingUuid),
      ...collections.filter((row) => !owned.has(`collections:${row.id}`)).map((row) => row.bookingUuid),
      ...requests.filter((row) => !owned.has(`refund_requests:${row.id}`)).map((row) => row.bookingUuid),
      ...refunds.filter((row) => !owned.has(`refunds:${row.id}`)).map((row) => bookingOf.get(row.id)!),
      ...audits.filter((row) => !owned.has(`approval_audit_events:${row.id}`)).map((row) => bookingOf.get(row.itemId)!),
    ])] };
  }
  @Get('read-model')
  async readModel(@Headers('x-bms-service-key') key: string) {
    const expected = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!expected || expected.length < 32 || !key || Buffer.byteLength(key) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(key), Buffer.from(expected))) throw new UnauthorizedException();
    const [work, collections, refunds] = await Promise.all([
      this.prisma.workOutcome.findMany(),
      // In creation order: the projection takes a booking's last collection as its payment method (spec bms/0037)
      this.prisma.collection.findMany({ where: { status: 'VERIFIED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      this.prisma.refund.findMany({ where: { projectionState: 'SYNCED' } }),
    ]);
    return { work, collections, refunds };
  }

  /**
   * Spec bms/0037, the analytics projection's 10-second runs: the bookings whose work outcome, verified
   * payments or refunds changed since an ISO time. Any change to a collection or refund counts, so a
   * payment that stops being verified is seen too.
   */
  @Get('read-model/changes')
  async readModelChanges(@Headers('x-bms-service-key') key: string, @Query('since') since?: string) {
    this.authenticate(key);
    const from = new Date(since ?? '');
    if (Number.isNaN(from.getTime())) throw new BadRequestException('since must be an ISO date and time');
    const [work, collections, refunds] = await Promise.all([
      this.prisma.workOutcome.findMany({ where: { updatedAt: { gte: from } }, select: { bookingUuid: true } }),
      this.prisma.collection.findMany({ where: { changedAt: { gte: from } }, select: { bookingUuid: true } }),
      this.prisma.refund.findMany({ where: { changedAt: { gte: from } }, select: { collectionId: true } }),
    ]);
    const refunded = refunds.length ? await this.prisma.collection.findMany({
      where: { id: { in: [...new Set(refunds.map((item) => item.collectionId))] } }, select: { bookingUuid: true },
    }) : [];
    return { bookingUuids: [...new Set([...work, ...collections, ...refunded].map((item) => item.bookingUuid))] };
  }

  /** Spec bms/0037: the read model of up to 1000 bookings (work outcomes, verified collections and their synced refunds). */
  @Post('read-model/by-bookings')
  async readModelByBookings(@Body() body: { bookingUuids?: unknown }, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const ids = body?.bookingUuids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return { work: [], collections: [], refunds: [] };
    const [work, collections] = await Promise.all([
      this.prisma.workOutcome.findMany({ where: { bookingUuid: { in: ids as string[] } } }),
      this.prisma.collection.findMany({ where: { bookingUuid: { in: ids as string[] }, status: 'VERIFIED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ]);
    const refunds = collections.length
      ? await this.prisma.refund.findMany({ where: { collectionId: { in: collections.map((item) => item.id) }, projectionState: 'SYNCED' } })
      : [];
    return { work, collections, refunds };
  }
}
