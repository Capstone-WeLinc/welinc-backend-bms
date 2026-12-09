import { BadRequestException, ConflictException, Controller, Get, Headers, Param, Post, Body, Query, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { DispatchService } from './dispatch.service';
import { TeamJobOrdersService } from './team-job-orders';
import { queueNotifications } from '../notifications/notification-outbox';
import { crewAccounts, tripChangedNotices } from '../notifications/dispatch-notices';

@Controller('internal/dispatch')
export class InternalDispatchController {
  constructor(private readonly prisma: PrismaService, private readonly dispatch: DispatchService, private readonly team: TeamJobOrdersService) {}
  private authenticate(key: string) {
    const expected = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!expected || expected.length < 32 || !key || Buffer.byteLength(key) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(key), Buffer.from(expected))) throw new UnauthorizedException();
  }
  /**
   * Every confirmed assignment, or (spec bms/0037, the analytics projection) every assignment in any
   * state that changed since an ISO time, so the projection also sees one that stopped being confirmed.
   */
  @Get('assignments')
  list(@Headers('x-bms-service-key') key: string, @Query('since') since?: string) {
    this.authenticate(key);
    if (since === undefined) return this.prisma.dispatchAssignment.findMany({ where: { state: 'CONFIRMED' } });
    const from = new Date(since);
    if (Number.isNaN(from.getTime())) throw new BadRequestException('since must be an ISO date and time');
    return this.prisma.dispatchAssignment.findMany({ where: { changedAt: { gte: from } } });
  }

  /** Spec bms/0037: the confirmed assignments of up to 1000 bookings, for the analytics projection. */
  @Post('assignments/by-bookings')
  byBookings(@Body() body: { bookingUuids?: unknown }, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const ids = body?.bookingUuids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return [];
    return this.prisma.dispatchAssignment.findMany({ where: { bookingUuid: { in: ids as string[] }, state: 'CONFIRMED' } });
  }
  /** The assigned driver's account for each confirmed trip (used by the completion demo seed). */
  @Post('assigned-driver-accounts')
  async assignedDriverAccounts(@Body() body: { bookingUuids?: unknown }, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const ids = body?.bookingUuids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    if (!ids.length) return [];
    const assignments = await this.prisma.dispatchAssignment.findMany({
      where: { bookingUuid: { in: ids as string[] }, state: 'CONFIRMED' },
      select: { bookingUuid: true, driverId: true },
    });
    const driverIds = [...new Set(assignments.flatMap((item) => item.driverId ? [item.driverId] : []))];
    const drivers = driverIds.length
      ? await this.prisma.driver.findMany({ where: { id: { in: driverIds } }, select: { id: true, userId: true } })
      : [];
    const userByDriver = new Map(drivers.map((driver) => [driver.id, driver.userId]));
    return assignments.map((item) => ({
      bookingUuid: item.bookingUuid,
      userId: item.driverId ? userByDriver.get(item.driverId) ?? null : null,
    }));
  }
  /**
   * Spec bms/0045, the demo seed: which of these bookings have a trip or job order someone edited or
   * made in the app, so the seed leaves their bookings alone.
   */
  @Post('demo-edited')
  async demoEdited(@Body() body: { bookingUuids?: unknown }, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const ids = body?.bookingUuids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    const where = { bookingUuid: { in: ids as string[] } };
    const [assignments, orders, seeded] = await Promise.all([
      this.prisma.dispatchAssignment.findMany({ where }),
      this.prisma.dispatchJobOrder.findMany({ where }),
      this.prisma.demoSeedRecord.findMany({ where, select: { tableName: true, recordId: true } }),
    ]);
    const owned = new Set(seeded.map((row) => `${row.tableName}:${row.recordId}`));
    const changed = (row: { createdAt: Date; updatedAt: Date }) => row.updatedAt.getTime() !== row.createdAt.getTime();
    const edited = [
      ...assignments.filter((row) => !owned.has(`dispatch_assignments:${row.id}`) || changed(row) || row.state !== 'CONFIRMED'),
      ...orders.filter((row) => !owned.has(`dispatch_job_orders:${row.id}`) || changed(row) || row.state !== 'ACTIVE' || row.needsUpdate),
    ];
    return { bookingUuids: [...new Set(edited.map((row) => row.bookingUuid))] };
  }
  @Get('job-orders/:bookingUuid')
  async jobOrder(@Param('bookingUuid') bookingUuid: string, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    return { item: await this.prisma.dispatchJobOrder.findUnique({ where: { bookingUuid } }) };
  }
  @Get('assignments/:bookingUuid')
  async assignment(@Param('bookingUuid') bookingUuid: string, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    return { item: await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid } }) };
  }
  @Get('trip-context/:bookingUuid')
  async tripContext(@Param('bookingUuid') bookingUuid: string, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingUuid)) {
      throw new BadRequestException('bookingUuid must be a UUID');
    }
    const started = await this.prisma.preTripStart.findUnique({ where: { bookingUuid } });
    if (!started) return { item: null };
    const inspection = await this.prisma.preTripInspection.findUnique({ where: { id: started.inspectionId } });
    if (!inspection || inspection.bookingUuid !== bookingUuid || inspection.vehicleId !== started.vehicleId) {
      throw new ConflictException('Started trip context does not match its pre-trip inspection');
    }
    return {
      item: {
        bookingUuid,
        tripId: inspection.tripId,
        vmmsVehicleId: started.vehicleId,
        startedAt: started.startedAt,
      },
    };
  }
  /**
   * The bookings a login works on as driver and as helper (spec bms/0022). Completion uses the
   * driver list to accept a post-service form only from the assigned driver.
   */
  @Get('team-bookings')
  async teamBookings(@Query('userId') userId: string, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    return this.team.teamBookings(String(userId ?? ''));
  }
  @Get('post-service-ready')
  async postServiceReady(@Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    return { bookingUuids: await this.dispatch.postServiceReadyBookingUuids() };
  }
  /** Spec bms/0033: the same check for only these bookings (up to 1000). */
  @Post('post-service-ready')
  async postServiceReadyFor(@Body() body: { bookingUuids?: unknown }, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const ids = body?.bookingUuids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 1000 booking UUIDs');
    }
    return { bookingUuids: ids.length ? await this.dispatch.postServiceReadyBookingUuids(ids as string[]) : [] };
  }
  @Get('booking-state/:bookingUuid')
  async bookingState(@Param('bookingUuid') bookingUuid: string, @Headers('x-bms-service-key') key: string) {
    this.authenticate(key);
    const order = await this.prisma.dispatchJobOrder.findUnique({ where: { bookingUuid } });
    return { distributed: order?.status === 'Distributed' };
  }
  @Post('validate-assignment/:bookingUuid')
  async validateAssignment(@Param('bookingUuid') bookingUuid: string, @Headers('x-bms-service-key') key: string, @Body() body: Record<string, unknown>) {
    this.authenticate(key);
    return this.dispatch.validateAssignment(bookingUuid, body);
  }
  @Post('approvals/:eventId')
  async approvalEffect(@Param('eventId') eventId: string, @Headers('x-bms-service-key') key: string, @Body() body: Record<string, unknown>) {
    this.authenticate(key);
    if (await this.prisma.approvalEventReceipt.findUnique({ where: { eventId } })) return { duplicate: true };
    const bookingUuid = String(body.bookingUuid ?? '');
    const type = String(body.type ?? '');
    const eventType = String(body.eventType ?? '');
    return this.prisma.$transaction(async (tx) => {
      await tx.approvalEventReceipt.create({ data: { eventId } });
      const order = await tx.dispatchJobOrder.findUnique({ where: { bookingUuid } });
      if (type === 'edit' && body.needsUpdate === true) {
        await tx.dispatchJobOrder.updateMany({ where: { bookingUuid }, data: { needsUpdate: true, updatedAt: new Date() } });
      }
      if (type === 'reschedule' || type === 'cancel' || eventType === 'BOOKING_CANCEL_APPROVED') {
        const cancelled = type === 'cancel' || eventType === 'BOOKING_CANCEL_APPROVED';
        const released = await tx.dispatchAssignment.findFirst({ where: { bookingUuid, state: 'CONFIRMED' } });
        // A cancellation tells the crew now (spec bms/0021). A reschedule remembers the team instead, and
        // each person hears whether they stay on the trip when it is assigned again (spec bms/0023).
        if (released && cancelled) {
          await queueNotifications(tx, tripChangedNotices({
            eventId, bookingUuid, bookingNo: String(body.bookingNo ?? 'Your trip'), cancelled: true,
            crew: await crewAccounts(tx, released.driverId, released.helperIds),
          }));
        }
        await tx.dispatchAssignment.updateMany({ where: { bookingUuid, state: 'CONFIRMED' }, data: {
          state: 'REJECTED', lastError: null, updatedAt: new Date(),
          ...(released && !cancelled
            ? { releasedDriverId: released.driverId, releasedHelperIds: released.helperIds }
            : { releasedDriverId: null, releasedHelperIds: [] }),
        } });
        if (order) await tx.dispatchJobOrder.update({ where: { id: order.id }, data: { state: 'SUPERSEDED', status: type === 'cancel' ? 'Cancelled' : 'Pending', updatedAt: new Date() } });
      }
      return { applied: true };
    });
  }
}
