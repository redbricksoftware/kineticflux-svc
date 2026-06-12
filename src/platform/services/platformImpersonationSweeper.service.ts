import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Repository } from 'typeorm';
import { ImpersonationSession, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { PlatformImpersonationService } from './platformImpersonation.service.js';

/**
 * Parse a numeric impersonation env var. Throws if the raw value is set but
 * non-numeric (NaN) so a typo in deployment config fails loudly rather than
 * silently producing Invalid Date / NaN-minute cutoffs.
 */
function parseImpersonationEnvInt(key: string, defaultValue: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Env var ${key} must be a finite number; got: "${raw}"`);
  }
  return parsed;
}

@Injectable()
export class PlatformImpersonationSweeperService {
  private readonly logger = new Logger(PlatformImpersonationSweeperService.name);

  constructor(
    @InjectRepository(ImpersonationSession, 'read') private readonly sessionsReader: Repository<ImpersonationSession>,
    @InjectRepository(RoleMembership, 'read') private readonly membershipsReader: Repository<RoleMembership>,
    private readonly impersonation: PlatformImpersonationService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweep(): Promise<void> {
    const start = Date.now();
    const idleMin = parseImpersonationEnvInt('IMPERSONATION_IDLE_TIMEOUT_MIN', 15);
    const hardCapH = parseImpersonationEnvInt('IMPERSONATION_HARD_CAP_HOURS', 4);
    const now = Date.now();

    const idleCutoff = new Date(now - idleMin * 60_000);
    const hardCapCutoff = new Date(now - hardCapH * 3_600_000);

    const idle = await this.sessionsReader.find({
      where: { endedAt: IsNull(), lastActivityAt: LessThan(idleCutoff) },
    });
    let idleEnded = 0;
    for (const s of idle) {
      try {
        // svc-28-F5: resolve the admin's real role from their platform-scoped
        // RoleMembership so the audit row is stamped accurately.
        const adminRole = await this.resolveAdminRole(s.adminUserId);
        await this.impersonation.end({ adminUserId: s.adminUserId, adminRole, endReason: 'idle' });
        idleEnded += 1;
      } catch (err) {
        this.logger.error(`Sweeper failed to end idle session ${s.id}`, err as Error);
      }
    }

    const overCap = await this.sessionsReader.find({
      where: { endedAt: IsNull(), startedAt: LessThan(hardCapCutoff) },
    });
    let hardCapEnded = 0;
    for (const s of overCap) {
      try {
        const adminRole = await this.resolveAdminRole(s.adminUserId);
        await this.impersonation.end({ adminUserId: s.adminUserId, adminRole, endReason: 'hard_cap' });
        hardCapEnded += 1;
      } catch (err) {
        this.logger.error(`Sweeper failed to end hard-capped session ${s.id}`, err as Error);
      }
    }

    this.logger.log(`sweep complete idleEnded=${idleEnded} hardCapEnded=${hardCapEnded} durationMs=${Date.now() - start}`);
  }

  /**
   * Resolve the platform role for an admin by looking up their null-org
   * RoleMembership. Falls back to PLATFORM_ADMIN on any lookup failure so
   * a DB error never prevents a session from being ended (svc-28-F5).
   */
  private async resolveAdminRole(adminUserId: string): Promise<'PLATFORM_ADMIN' | 'SUPER_ADMIN'> {
    try {
      const membership = await this.membershipsReader.findOne({
        where: { userId: adminUserId, organizationId: IsNull(), isActive: true },
        relations: { role: true },
      });
      return membership?.role?.roleENUM === RoleENUM.SUPER_ADMIN ? 'SUPER_ADMIN' : 'PLATFORM_ADMIN';
    } catch {
      return 'PLATFORM_ADMIN';
    }
  }
}
