import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthPendingAuthorization } from '@kineticflux/shared-dto/oauth/oauthPendingAuthorization.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';

/** A DYNAMIC (RFC 7591 self-registered) client with no durable artifacts is an abandoned registration after this age. */
const DYNAMIC_CLIENT_ORPHAN_TTL_MS = 24 * 60 * 60 * 1000; // 24h
/** Leader-lock TTL — covers the worst-case sweep duration (generous, mirrors SessionCleanupCronService). */
const LOCK_TTL_MS = 60_000;
/** Redis leader-lock name (full key `kf:leaderlock:cron:oauth-gc`). */
const LOCK_NAME = 'cron:oauth-gc';

/**
 * Per-table reap counts returned by {@link OauthGcService.run} and emitted on
 * {@link OAUTH_EVENTS.GC_SWEPT}. Key names deliberately avoid the
 * token/secret/code/ticket substrings so the OauthAuditService payload-hygiene
 * guard passes them through (they are counts, never material).
 */
export interface OauthGcCounts {
  /** oauth_authorization_codes rows past `expiresAt`. */
  expiredAuthorizations: number;
  /** oauth_pending_authorizations rows past `expiresAt`. */
  expiredPendingRequests: number;
  /** oauth_refresh_tokens rows past `expiresAt` (includes orphaned undelivered successors — same 30d expiry). */
  expiredRefresh: number;
  /** abandoned DYNAMIC oauth_clients (>24h old, no consent grant, no refresh token). */
  orphanedClients: number;
}

/**
 * Daily garbage-collector for the OAuth 2.1 authorization server (program C
 * task 12). Reaps expired short-lived artifacts and abandoned self-registered
 * clients so the tables don't grow without bound.
 *
 * Multi-pod safety: the scheduled entry point acquires the shared Redis leader
 * lock so exactly one replica sweeps per tick — the canonical pattern used by
 * `SessionCleanupCronService`. `run()` itself carries no lease so it stays a
 * pure, directly-testable unit (the caller owns leadership).
 */
@Injectable()
export class OauthGcService {
  private readonly logger = new Logger(OauthGcService.name);

  constructor(
    @InjectRepository(OAuthAuthorizationCode) private readonly codes: Repository<OAuthAuthorizationCode>,
    @InjectRepository(OAuthPendingAuthorization) private readonly pending: Repository<OAuthPendingAuthorization>,
    @InjectRepository(OAuthRefreshToken) private readonly refresh: Repository<OAuthRefreshToken>,
    @InjectRepository(OAuthClient) private readonly clients: Repository<OAuthClient>,
    @InjectRepository(OAuthConsentGrant) private readonly grants: Repository<OAuthConsentGrant>,
    private readonly leaderLock: RedisLeaderLockService,
    private readonly audit: OauthAuditService,
  ) {}

  /**
   * Cluster-leased daily entry point. Exactly one replica wins the lock and runs
   * the sweep; peers (and any tick where Redis is unreachable) skip. Runs at 4AM
   * to stagger off SessionCleanupCronService's 3AM prune. A Redis error resolves
   * to "skip" via `.catch(() => false)` — a destructive job must never proceed
   * without confirming leadership.
   */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async scheduledSweep(): Promise<void> {
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('oauth GC: did not acquire leader lock — skipping tick');
      return;
    }
    try {
      await this.run();
    } finally {
      await this.leaderLock.release(LOCK_NAME);
    }
  }

  /**
   * The sweep itself (no lease — the caller owns leadership). Deletes:
   *  - expired authorization codes, pending authorizations, and refresh tokens
   *    (`expiresAt < now`). The expired-refresh sweep also mops up the orphaned
   *    undelivered successor rows from the validate-before-consume path, which
   *    carry the same 30d expiry;
   *  - abandoned DYNAMIC clients older than 24h that hold NO consent grant AND
   *    NO refresh token (a self-registered public client that never completed a
   *    consented flow). Bounded query count — candidates, two batched existence
   *    probes, one delete — never N+1.
   *
   * Emits a safe summary count on {@link OAUTH_EVENTS.GC_SWEPT} and returns the
   * per-table totals.
   */
  async run(): Promise<OauthGcCounts> {
    const now = new Date();

    const expiredAuthorizations = (await this.codes.delete({ expiresAt: LessThan(now) })).affected ?? 0;
    const expiredPendingRequests = (await this.pending.delete({ expiresAt: LessThan(now) })).affected ?? 0;
    const expiredRefresh = (await this.refresh.delete({ expiresAt: LessThan(now) })).affected ?? 0;
    const orphanedClients = await this.reapAbandonedDynamicClients(now);

    const counts: OauthGcCounts = { expiredAuthorizations, expiredPendingRequests, expiredRefresh, orphanedClients };
    this.audit.record(OAUTH_EVENTS.GC_SWEPT, { ...counts });
    this.logger.log(`oauth GC swept ${JSON.stringify(counts)}`);
    return counts;
  }

  /**
   * Reap DYNAMIC clients older than 24h with no durable artifact. All reads use
   * the writer repos (not a replica) so a just-created consent grant / refresh
   * token can't be missed on replica lag and cause us to delete a live client.
   */
  private async reapAbandonedDynamicClients(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - DYNAMIC_CLIENT_ORPHAN_TTL_MS);
    const candidates = await this.clients.find({
      where: { kind: OAuthClientKindENUM.DYNAMIC, createdAt: LessThan(cutoff) },
      select: { clientId: true },
    });
    if (candidates.length === 0) return 0;

    const ids = candidates.map((row) => row.clientId);
    const [granted, refreshed] = await Promise.all([
      this.grants.find({ where: { clientId: In(ids) }, select: { clientId: true } }),
      this.refresh.find({ where: { clientId: In(ids) }, select: { clientId: true } }),
    ]);
    // Keep any candidate that holds a consent grant OR a refresh token; an orphan
    // has neither.
    const keep = new Set<string>([...granted.map((row) => row.clientId), ...refreshed.map((row) => row.clientId)]);
    const orphanIds = ids.filter((id) => !keep.has(id));
    if (orphanIds.length === 0) return 0;

    return (await this.clients.delete({ clientId: In(orphanIds) })).affected ?? 0;
  }
}
