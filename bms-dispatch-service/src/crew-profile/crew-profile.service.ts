import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DirectoryClient } from '../auth/directory.client';
import { manilaToday } from '../crew-leave/crew-leave.service';
import { queueNotifications } from '../notifications/notification-outbox';
import { PrismaService } from '../prisma.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_CHARACTERS = /^[+0-9\s().-]+$/;
const REQUESTED = 'Requested';

type CrewRole = 'DRIVER' | 'HELPER';
type CrewRecord = {
  id: string;
  userId: string | null;
  emergencyName: string | null;
  emergencyContact: string | null;
  licenseNumber?: string | null;
  licenseType?: string;
  licenseExpiry?: Date | null;
  isActive: boolean;
  deletedAt?: Date | null;
};

function calendarDate(value: unknown, name: string) {
  const text = typeof value === 'string' ? value : '';
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new BadRequestException(`Choose a valid ${name}`);
  }
  return text;
}

function dateOnly(value: Date | null | undefined) {
  return value?.toISOString().slice(0, 10) ?? null;
}

function normalizePhMobile(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || !PHONE_CHARACTERS.test(value.trim())) return null;
  const digits = value.replace(/\D/g, '');
  if (/^09\d{9}$/.test(digits)) return `+63${digits.slice(1)}`;
  if (/^639\d{9}$/.test(digits)) return `+${digits}`;
  if (/^9\d{9}$/.test(digits)) return `+63${digits}`;
  return null;
}

@Injectable()
export class CrewProfileService {
  constructor(private readonly prisma: PrismaService, private readonly directory: DirectoryClient) {}

  private async resolve(actor: string, role: string): Promise<CrewRecord & { role: CrewRole }> {
    if (!UUID.test(actor)) throw new ForbiddenException('Your login is not linked to an active crew profile');
    if (role === 'DRIVER') {
      const driver = await this.prisma.driver.findFirst({
        where: { userId: actor, isActive: true, deletedAt: null },
        select: {
          id: true, userId: true, emergencyName: true, emergencyContact: true,
          licenseNumber: true, licenseType: true, licenseExpiry: true, isActive: true, deletedAt: true,
        },
      });
      if (driver) return { ...driver, role: 'DRIVER' };
    } else if (role === 'HELPER') {
      const helper = await this.prisma.helper.findFirst({
        where: { userId: actor, isActive: true },
        select: { id: true, userId: true, emergencyName: true, emergencyContact: true, isActive: true },
      });
      if (helper) return { ...helper, role: 'HELPER' };
    }
    throw new ForbiddenException('Your login is not linked to an active crew profile');
  }

  private async latestRenewal(driverId: string) {
    return this.prisma.driverLicenseRenewalRequest.findFirst({
      where: { driverId },
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, status: true, proposedExpiry: true, decisionReason: true, requestedAt: true },
    });
  }

  async getSelf(actor: string, role: string) {
    const crew = await this.resolve(actor, role);
    const renewal = crew.role === 'DRIVER' ? await this.latestRenewal(crew.id) : null;
    return {
      role: crew.role,
      emergencyName: crew.emergencyName ?? '',
      emergencyContact: crew.emergencyContact ?? '',
      ...(crew.role === 'DRIVER' ? {
        license: {
          number: crew.licenseNumber,
          type: crew.licenseType,
          expiry: dateOnly(crew.licenseExpiry),
        },
        renewalRequest: renewal ? {
          id: renewal.id,
          status: renewal.status,
          proposedExpiry: dateOnly(renewal.proposedExpiry),
          decisionReason: renewal.decisionReason,
          requestedAt: renewal.requestedAt.toISOString(),
        } : null,
      } : {}),
    };
  }

  async updateEmergencyContact(actor: string, role: string, input: Record<string, unknown>) {
    const crew = await this.resolve(actor, role);
    const emergencyName = typeof input.name === 'string' ? input.name.trim() : '';
    const emergencyContact = normalizePhMobile(input.phone);
    if (!emergencyName || emergencyName.length > 160) {
      throw new BadRequestException('Emergency contact name is required (160 characters or fewer)');
    }
    if (!emergencyContact) throw new BadRequestException('Enter a valid Philippine mobile number');

    if (crew.role === 'DRIVER') {
      await this.prisma.driver.update({ where: { id: crew.id }, data: { emergencyName, emergencyContact } });
    } else {
      await this.prisma.helper.update({ where: { id: crew.id }, data: { emergencyName, emergencyContact } });
    }
    return this.getSelf(actor, role);
  }

  async submitLicenseRenewal(actor: string, value: unknown) {
    const crew = await this.resolve(actor, 'DRIVER');
    const proposedExpiry = calendarDate(value, 'new license expiry date');
    if (proposedExpiry <= manilaToday()) {
      throw new BadRequestException('The new license expiry date must be in the future');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`license-renewal:${crew.id}`}, 0))`;
      const pending = await tx.driverLicenseRenewalRequest.findFirst({
        where: { driverId: crew.id, status: REQUESTED },
      });
      if (pending) {
        if (dateOnly(pending.proposedExpiry) === proposedExpiry) return;
        throw new ConflictException('A license renewal request is already awaiting Admin review');
      }
      await tx.driverLicenseRenewalRequest.create({
        data: {
          driverId: crew.id,
          proposedExpiry: new Date(`${proposedExpiry}T00:00:00.000Z`),
          requestedBy: actor,
        },
      });
    });
    return this.getSelf(actor, 'DRIVER');
  }

  async listLicenseRenewals() {
    const requests = await this.prisma.driverLicenseRenewalRequest.findMany({
      where: { status: REQUESTED },
      include: {
        driver: {
          select: { id: true, userId: true, licenseExpiry: true },
        },
      },
      orderBy: { requestedAt: 'asc' },
    });
    const accountIds = requests.flatMap((request) => request.driver.userId ? [request.driver.userId] : []);
    const people = accountIds.length ? await this.directory.lookup(accountIds) : new Map();
    return {
      items: requests.map((request) => ({
        id: request.id,
        driverId: request.driverId,
        driverName: request.driver.userId ? people.get(request.driver.userId)?.name ?? 'Unknown user' : 'Unknown user',
        currentExpiry: dateOnly(request.driver.licenseExpiry),
        proposedExpiry: dateOnly(request.proposedExpiry),
        requestedAt: request.requestedAt.toISOString(),
      })),
    };
  }

  async decideLicenseRenewal(id: string, actor: string, status: 'Approved' | 'Rejected', reason?: unknown) {
    if (!UUID.test(id)) throw new BadRequestException('Invalid license renewal request ID');
    const decisionReason = status === 'Rejected' && typeof reason === 'string' ? reason.trim() : null;
    if (status === 'Rejected' && (!decisionReason || decisionReason.length > 500)) {
      throw new BadRequestException('A rejection reason is required (500 characters or fewer)');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`license-renewal-request:${id}`}, 0))`;
      const request = await tx.driverLicenseRenewalRequest.findUnique({ where: { id } });
      if (!request) throw new NotFoundException('License renewal request not found');
      if (request.status !== REQUESTED) throw new ConflictException('This license renewal request has already been decided');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`license-renewal:${request.driverId}`}, 0))`;

      const changed = await tx.driverLicenseRenewalRequest.updateMany({
        where: { id, status: REQUESTED },
        data: { status, decidedBy: actor, decidedAt: new Date(), decisionReason },
      });
      if (changed.count !== 1) throw new ConflictException('This license renewal request has already been decided');

      if (status === 'Approved') {
        const updated = await tx.driver.updateMany({
          where: { id: request.driverId, isActive: true, deletedAt: null },
          data: { licenseExpiry: request.proposedExpiry },
        });
        if (updated.count !== 1) throw new NotFoundException('Active driver record not found');
      }

      await queueNotifications(tx, [{
        dedupeKey: `driver.license-renewal:${request.id}:${status.toLowerCase()}`,
        userId: request.requestedBy,
        actorId: actor,
        kind: `driver.license_renewal.${status.toLowerCase()}`,
        title: status === 'Approved' ? 'Your license renewal was approved' : 'Your license renewal was rejected',
        message: status === 'Approved'
          ? `Your license expiry date is now ${dateOnly(request.proposedExpiry)}.`
          : `Your renewal request was rejected: ${decisionReason}`,
      }]);

      return {
        id: request.id,
        status,
        proposedExpiry: dateOnly(request.proposedExpiry),
        decisionReason,
      };
    });
  }
}
