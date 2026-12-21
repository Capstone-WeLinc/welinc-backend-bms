import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { HELP_STEP_IDS, HELP_TIP_IDS, type HelpProgressView } from './help-ids';

type Row = { welcomeDismissedAt: Date | null; stepsDone: string[]; tipsSeen: string[] };
const EMPTY: HelpProgressView = { welcomeDismissedAt: null, stepsDone: [], tipsSeen: [] };
const view = (row: Row | null): HelpProgressView =>
  row ? { welcomeDismissedAt: row.welcomeDismissedAt?.toISOString() ?? null, stepsDone: row.stepsDone, tipsSeen: row.tipsSeen } : EMPTY;

/** The signed-in person's own first time help progress (spec bms/0089). Never touches another person's row. */
@Injectable()
export class HelpService {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<HelpProgressView> {
    return view(await this.prisma.helpProgress.findUnique({ where: { userId } }));
  }

  /** Exactly one change per call; adding the same id twice changes nothing. */
  async change(userId: string, body: unknown): Promise<HelpProgressView> {
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const given = ['dismissWelcome', 'stepDone', 'tipSeen'].filter((key) => input[key] !== undefined);
    if (given.length !== 1) throw new BadRequestException({ code: 'ONE_HELP_CHANGE', message: 'Send exactly one change.' });

    if (input.dismissWelcome !== undefined) {
      if (input.dismissWelcome !== true) throw new BadRequestException({ code: 'ONE_HELP_CHANGE', message: 'dismissWelcome must be true.' });
      await this.prisma.$executeRaw`
        INSERT INTO help_progress (user_id, welcome_dismissed_at) VALUES (${userId}::uuid, now())
        ON CONFLICT (user_id) DO UPDATE SET welcome_dismissed_at = COALESCE(help_progress.welcome_dismissed_at, now()), updated_at = now()`;
    } else if (input.stepDone !== undefined) {
      const id = this.known(input.stepDone, HELP_STEP_IDS);
      await this.prisma.$executeRaw`
        INSERT INTO help_progress (user_id, steps_done) VALUES (${userId}::uuid, ARRAY[${id}]::varchar(30)[])
        ON CONFLICT (user_id) DO UPDATE SET steps_done = array_append(help_progress.steps_done, ${id}), updated_at = now()
        WHERE NOT (${id} = ANY(help_progress.steps_done))`;
    } else {
      const id = this.known(input.tipSeen, HELP_TIP_IDS);
      await this.prisma.$executeRaw`
        INSERT INTO help_progress (user_id, tips_seen) VALUES (${userId}::uuid, ARRAY[${id}]::varchar(30)[])
        ON CONFLICT (user_id) DO UPDATE SET tips_seen = array_append(help_progress.tips_seen, ${id}), updated_at = now()
        WHERE NOT (${id} = ANY(help_progress.tips_seen))`;
    }
    return this.get(userId);
  }

  private known(value: unknown, ids: readonly string[]): string {
    if (typeof value !== 'string' || !ids.includes(value)) throw new BadRequestException({ code: 'UNKNOWN_HELP_ID', message: 'Unknown help id.' });
    return value;
  }
}
