import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, Repository } from 'typeorm';
import { ImpersonationSession, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { PlatformImpersonationService } from './platformImpersonation.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const LOCK_NAME = 'cron:platform-impersonation-sweeper';
const LOCK_TTL_MS = 4 * 60 * 1000; // 4 min — sweep runs every 5 min, generously above expected duration

/** Cap per find() page so a large backlog is drained in bounded batches rather than loaded whole. */
const PAGE_SIZE = 200;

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
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweep(): Promise<void> {
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('impersonation sweep: did not acquire leader lock — skipping tick');
      return;
    }
    try {
      await this.doSweep();
    } finally {
      await this.leaderLock.release(LOCK_NAME);
    }
  }

  private async doSweep(): Promise<void> {
    const start = Date.now();
    const idleMin = parseImpersonationEnvInt('IMPERSONATION_IDLE_TIMEOUT_MIN', 15);
    const hardCapH = parseImpersonationEnvInt('IMPERSONATION_HARD_CAP_HOURS', 4);
    const now = Date.now();

    const idleCutoff = new Date(now - idleMin * 60_000);
    const hardCapCutoff = new Date(now - hardCapH * 3_600_000);

    const idleEnded = await this.endSessionsMatching({ endedAt: IsNull(), lastActivityAt: LessThan(idleCutoff) }, 'idle');
    const hardCapEnded = await this.endSessionsMatching({ endedAt: IsNull(), startedAt: LessThan(hardCapCutoff) }, 'hard_cap');

    this.logger.log(`sweep complete idleEnded=${idleEnded} hardCapEnded=${hardCapEnded} durationMs=${Date.now() - start}`);
  }

  /**
   * Drain all sessions matching `where` in PAGE_SIZE-bounded batches (instead
   * of one unbounded find()), batch-resolving admin roles for each page via a
   * single `In(...)` query instead of one per-session round-trip.
   */
  private async endSessionsMatching(where: Record<string, unknown>, endReason: 'idle' | 'hard_cap'): Promise<number> {
    let ended = 0;
    for (;;) {
      const page = await this.sessionsReader.find({ where, take: PAGE_SIZE });
      if (page.length === 0) break;

      const roleByUserId = await this.resolveAdminRoles(page.map((s) => s.adminUserId));
      for (const s of page) {
        try {
          const adminRole = roleByUserId.get(s.adminUserId) ?? 'PLATFORM_ADMIN';
          await this.impersonation.end({ adminUserId: s.adminUserId, adminRole, endReason });
          ended += 1;
        } catch (err) {
          this.logger.error(`Sweeper failed to end ${endReason} session ${s.id}`, err as Error);
        }
      }

      // impersonation.end() clears endedAt on the row, so a subsequent page
      // fetch on the same `where` (endedAt IS NULL) naturally excludes rows
      // just processed — no explicit cursor/offset needed. If a page came
      // back smaller than PAGE_SIZE the backlog is drained.
      if (page.length < PAGE_SIZE) break;
    }
    return ended;
  }

  /**
   * Resolve platform roles for a batch of admins in a single query
   * (svc-28-F5: stamp the real role on the audit row) instead of one
   * RoleMembership lookup per session. Falls back to PLATFORM_ADMIN for any
   * admin missing from the result (no membership, or the batch query itself
   * failed) so a DB error never prevents a session from being ended.
   */
  private async resolveAdminRoles(adminUserIds: string[]): Promise<Map<string, 'PLATFORM_ADMIN' | 'SUPER_ADMIN'>> {
    const result = new Map<string, 'PLATFORM_ADMIN' | 'SUPER_ADMIN'>();
    const uniqueIds = [...new Set(adminUserIds)];
    if (uniqueIds.length === 0) return result;

    try {
      const memberships = await this.membershipsReader.find({
        where: { userId: In(uniqueIds), organizationId: IsNull(), isActive: true },
        relations: { role: true },
      });
      for (const m of memberships) {
        result.set(m.userId, m.role?.roleENUM === RoleENUM.SUPER_ADMIN ? 'SUPER_ADMIN' : 'PLATFORM_ADMIN');
      }
    } catch {
      // Swallow: any adminUserId absent from `result` falls back to
      // PLATFORM_ADMIN at the call site, matching the prior per-row behavior.
    }
    return result;
  }
}
