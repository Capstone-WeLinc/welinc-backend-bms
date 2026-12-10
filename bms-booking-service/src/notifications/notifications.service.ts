import { BadRequestException, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { categoriesFor, mutedKinds } from './notification-categories';
import { MAX_BATCH, type NotificationInput } from './notification-input';

type Db = Prisma.TransactionClient | PrismaService;

/** How long a notification stays in the bell (spec bms/0021). */
export const KEEP_DAYS = 60;
/** The most the bell lists at once. */
export const LIST_LIMIT = 40;
const SWEEP_MS = 6 * 60 * 60 * 1000;

export type Viewer = { userId: string; roles: string[] };

/** The notifications a person sees: theirs, or their role's, minus the ones they caused themselves. */
export function visibleTo(viewer: Viewer, now = new Date()): Prisma.NotificationWhereInput {
  return {
    createdAt: { gte: new Date(now.getTime() - KEEP_DAYS * 86_400_000) },
    OR: [{ recipientUserId: viewer.userId }, { recipientRole: { in: viewer.roles } }],
    // `NOT actorId = me` would also drop rows with no actor (SQL null), so spell it out
    AND: [{ OR: [{ actorId: null }, { actorId: { not: viewer.userId } }] }],
  };
}

/** Mobile inbox notices are strictly addressed to the signed-in person, never to a role. */
export function addressedTo(viewer: Viewer, now = new Date()): Prisma.NotificationWhereInput {
  return {
    createdAt: { gte: new Date(now.getTime() - KEEP_DAYS * 86_400_000) },
    recipientUserId: viewer.userId,
    AND: [{ OR: [{ actorId: null }, { actorId: { not: viewer.userId } }] }],
  };
}

export function toRows(items: NotificationInput[]): Prisma.NotificationCreateManyInput[] {
  return items.map((item) => ({
    dedupeKey: item.dedupeKey,
    recipientRole: item.role ?? null,
    recipientUserId: item.userId ?? null,
    actorId: item.actorId ?? null,
    kind: item.kind,
    title: item.title,
    message: item.message,
    href: item.href ?? null,
    bookingUuid: item.bookingUuid ?? null,
  }));
}

/**
 * In-app notifications (spec bms/0021). Writers call `add` inside their own transaction, so a
 * notification exists exactly when the change it describes does. Dispatch and Completion deliver
 * theirs through `/internal/notifications`.
 */
@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Adds notifications in the caller's transaction. A repeated dedupe key is skipped. */
  async add(db: Db, items: NotificationInput[]) {
    if (!items.length) return 0;
    const { count } = await db.notification.createMany({ data: toRows(items), skipDuplicates: true });
    return count;
  }

  /**
   * A batch from another BMS service. A booking that no longer exists is dropped from the link
   * (its notification is still kept), so a deleted booking never blocks the sender's outbox.
   */
  async receive(items: NotificationInput[]) {
    const batch = items.slice(0, MAX_BATCH);
    const ids = [...new Set(batch.map((item) => item.bookingUuid).filter((id): id is string => Boolean(id)))];
    const existing = ids.length
      ? new Set((await this.prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((row) => row.id))
      : new Set<string>();
    const checked = batch.map((item) => (item.bookingUuid && !existing.has(item.bookingUuid) ? { ...item, bookingUuid: null } : item));
    return { accepted: await this.add(this.prisma, checked) };
  }

  async list(viewer: Viewer) {
    return this.listWhere(await this.bellWhere(viewer), viewer);
  }

  /** The web bell: what the person may see, less the categories they turned off (spec bms/0077). */
  private async bellWhere(viewer: Viewer): Promise<Prisma.NotificationWhereInput> {
    const kinds = mutedKinds(await this.mutedKeys(viewer));
    return kinds.length ? { ...visibleTo(viewer), kind: { notIn: kinds } } : visibleTo(viewer);
  }

  private async mutedKeys(viewer: Viewer) {
    const rows = await this.prisma.notificationMute.findMany({ where: { userId: viewer.userId }, select: { category: true } });
    return rows.map((row) => row.category);
  }

  async preferences(viewer: Viewer) {
    const muted = new Set(await this.mutedKeys(viewer));
    return {
      categories: categoriesFor(viewer.roles).map(({ key, group, label, description, required }) =>
        ({ key, group, label, description, required, enabled: required || !muted.has(key) })),
    };
  }

  async setPreference(viewer: Viewer, key: string, enabled: boolean) {
    const category = categoriesFor(viewer.roles).find((item) => item.key === key);
    if (!category) throw new NotFoundException('Notification category not found');
    if (category.required) throw new BadRequestException('This notification cannot be turned off');
    if (enabled) await this.prisma.notificationMute.deleteMany({ where: { userId: viewer.userId, category: key } });
    else await this.prisma.notificationMute.createMany({ data: [{ userId: viewer.userId, category: key }], skipDuplicates: true });
    return this.preferences(viewer);
  }

  async resetPreferences(viewer: Viewer) {
    await this.prisma.notificationMute.deleteMany({ where: { userId: viewer.userId } });
    return this.preferences(viewer);
  }

  async listMine(viewer: Viewer) {
    return this.listWhere(addressedTo(viewer), viewer);
  }

  private async listWhere(where: Prisma.NotificationWhereInput, viewer: Viewer) {
    const [rows, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where, orderBy: { createdAt: 'desc' }, take: LIST_LIMIT,
        include: {
          reads: { where: { userId: viewer.userId }, select: { readAt: true } },
          // The mobile app opens and names the trip a notice is about (spec bms/0023).
          booking: { select: { bookingNo: true } },
        },
      }),
      this.prisma.notification.count({ where: { ...where, reads: { none: { userId: viewer.userId } } } }),
    ]);
    return {
      unread,
      items: rows.map((row) => ({
        id: row.id, kind: row.kind, title: row.title, message: row.message, href: row.href,
        createdAt: row.createdAt.toISOString(), read: row.reads.length > 0,
        bookingUuid: row.bookingUuid, bookingNo: row.booking?.bookingNo ?? null,
      })),
    };
  }

  async markRead(id: string, viewer: Viewer) {
    const visible = await this.prisma.notification.findFirst({ where: { ...visibleTo(viewer), id }, select: { id: true } });
    if (!visible) throw new NotFoundException('Notification not found');
    await this.prisma.notificationRead.createMany({ data: [{ notificationId: id, userId: viewer.userId }], skipDuplicates: true });
    return { read: true };
  }

  async markMineRead(id: string, viewer: Viewer) {
    const visible = await this.prisma.notification.findFirst({ where: { ...addressedTo(viewer), id }, select: { id: true } });
    if (!visible) throw new NotFoundException('Notification not found');
    await this.prisma.notificationRead.createMany({ data: [{ notificationId: id, userId: viewer.userId }], skipDuplicates: true });
    return { read: true };
  }

  async markAllRead(viewer: Viewer) {
    return this.markAllWhere(await this.bellWhere(viewer), viewer);
  }

  async markMineAllRead(viewer: Viewer) {
    return this.markAllWhere(addressedTo(viewer), viewer);
  }

  private async markAllWhere(where: Prisma.NotificationWhereInput, viewer: Viewer) {
    const unread = await this.prisma.notification.findMany({
      where: { ...where, reads: { none: { userId: viewer.userId } } }, select: { id: true },
    });
    if (unread.length) {
      await this.prisma.notificationRead.createMany({
        data: unread.map((row) => ({ notificationId: row.id, userId: viewer.userId })), skipDuplicates: true,
      });
    }
    return { read: unread.length };
  }

  /** Drops notifications (and their read marks) past the keep window. */
  async sweep(now = new Date()) {
    const { count } = await this.prisma.notification.deleteMany({
      where: { createdAt: { lt: new Date(now.getTime() - KEEP_DAYS * 86_400_000) } },
    });
    return count;
  }
}
