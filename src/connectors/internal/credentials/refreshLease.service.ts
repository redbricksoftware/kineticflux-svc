import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { KFMetrics } from '../../../shared/metrics/kfMetrics.js';
import {
  CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS,
  CONNECTOR_REFRESH_LEASE_EDIT_MARK_MS,
  CONNECTOR_REFRESH_LEASE_EDIT_WAIT_MS,
  CONNECTOR_REFRESH_LEASE_HOLD_LIMIT_MS,
  CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS,
  CONNECTOR_REFRESH_LEASE_TTL_MS,
  CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS,
  connectorRefreshLeaseKey,
} from './refreshLease.constants.js';

/**
 * Release the lease ONLY if we still hold it, as one atomic step.
 *
 * A plain `DEL` is a real bug here, not a nicety: if our own materialise
 * overran the TTL, the lease has already expired and been re-acquired by the
 * next resolve — a bare `DEL` would then delete SOMEONE ELSE'S lease and let a
 * third resolve in alongside them, reintroducing exactly the concurrent refresh
 * this service exists to prevent. Comparing the fencing token first makes the
 * release a no-op in that case.
 */
const RELEASE_IF_OWNED_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

/**
 * Take the lease if nobody has it. While an edit waits, only an edit gets it: the runs that keep coming would
 * otherwise take it each time (svc-1016-05).
 */
const ACQUIRE_LUA = `if ARGV[3] ~= '' then redis.call('SET', KEYS[2], '1', 'PX', ARGV[3]) elseif redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2], 'NX') then redis.call('DEL', KEYS[2]) return 1 end
return 0`;

/** Extend the lease ONLY if we still hold it. */
const RENEW_IF_OWNED_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0`;

/** False when another server may have taken over the lease. */
export type StillLeased = () => Promise<boolean>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Single-flight lease over credential materialisation for one
 * SecretRef.
 *
 * WHAT IT FIXES (2026-08-10 plan, §Security-review follow-ups, [MED, class-wide])
 * ------------------------------------------------------------------------------
 * Every OAuth2 materialiser that refreshes an access token does a
 * read-modify-write on ONE Vault `SecretRef`: read `{accessToken, refreshToken}`,
 * POST the refresh grant, write back the rotated pair. With no lock, two runs
 * resolving the same connector instance at once both read the SAME refresh
 * token and both redeem it. For a vendor whose refresh token is SINGLE-USE with
 * no reuse grace window — Gusto — the second redemption fails and, worse, the
 * losing write-back can clobber the winner's rotated token, stranding the
 * connection behind a misleading "re-authorize" message. Gusto's 2-hour access
 * token makes the race routinely reachable (~every 100 minutes per active
 * instance); xero, quickbooks, zoom, jira and square carry the same shape with
 * 30–100-day tokens, so they hit it rarely rather than never.
 *
 * WHICH RESOLVES TAKE IT, AND WHAT IT WRAPS
 * ----------------------------------------
 * Only a resolve that is about to renew a stored token: a materialiser that stores
 * nothing has nothing to race for, and a hundred runs of one flow must not queue for a
 * token that is still good (svc-029-01). It wraps the whole "read SecretRef → decrypt →
 * parse → dispatch materialiser" block, so a run that has waited reads the SecretRef that
 * the winner just wrote, finds a fresh `accessTokenExpiresAt` and renews nothing.
 *
 * DEGRADED MODE
 * -------------
 * Any Redis error proceeds WITHOUT the lease rather than failing the resolve. Credential
 * resolution sits on the run critical path: failing it closed would convert a Redis blip
 * into every connector-using flow run failing, to prevent a race whose worst case is one
 * run failing with a re-authorize message. A holder that takes too long is different: it
 * is there, so the waiter gets a 503 and tries again.
 * `kf.connector_refresh_lease.degraded_total` counts both.
 */
@Injectable()
export class ConnectorRefreshLeaseService {
  private readonly logger = new Logger(ConnectorRefreshLeaseService.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Run `work` with at most one concurrent execution per SecretRef
   * across the whole cluster.
   *
   * A caller that re-reads its inputs inside `work` (as the credential resolver does)
   * gets the winner's freshly-written state. Throws a 503 when another one holds the
   * lease for longer than the wait budget.
   *
   * A server that stands still longer than the lease lives can wake up beside its
   * successor. `work` must therefore ask `stillLeased` just before it writes. `isAlone`
   * is false when Redis is away, so that others may be doing the same.
   *
   * `whileWaiting` is asked whenever another one has let go of the lease: what it gives is
   * the answer, without the lease. So those who wait do not go through it one by one when
   * the first has done the work for all (svc-1009-01).
   */
  async runExclusive<T>(secretRefId: string, work: (stillLeased: StillLeased, isAlone: boolean) => Promise<T>, whileWaiting?: () => Promise<T | undefined>): Promise<T> {
    return this.runWithLease(secretRefId, work, { isEdit: false, whileWaiting });
  }

  /** For somebody who changes the stored credentials: goes before the runs that wait, and waits longer. */
  async runEdit<T>(secretRefId: string, work: () => Promise<T>): Promise<T> {
    return this.runWithLease(secretRefId, work, { isEdit: true });
  }

  private async runWithLease<T>(secretRefId: string, work: (stillLeased: StillLeased, isAlone: boolean) => Promise<T>, how: { isEdit: boolean; whileWaiting?: () => Promise<T | undefined> }): Promise<T> {
    const key = connectorRefreshLeaseKey(secretRefId);
    // Fencing token: proves at release time that the lease we are dropping is
    // still the one we took, and not a successor's after an overrun expiry.
    const token = randomUUID();
    const got = await this.acquire(key, token, secretRefId, how);
    if (typeof got === 'object') return got.answer;
    const acquired = got;
    const stopRenewing = acquired ? this.keepRenewing(key, token) : undefined;

    try {
      return await work(() => (acquired ? this.isOwned(key, token) : Promise.resolve(true)), acquired);
    } finally {
      stopRenewing?.();
      if (acquired) await this.release(key, token);
    }
  }

  /**
   * Hold the lease for as long as the work takes, so that its TTL can be short and a
   * crash of this server blocks the next run only briefly. Work that hangs loses it.
   */
  private keepRenewing(key: string, token: string): () => void {
    const until = Date.now() + CONNECTOR_REFRESH_LEASE_HOLD_LIMIT_MS;
    const timer = setInterval(() => {
      if (Date.now() >= until) return clearInterval(timer);
      // A failed renewal is tried again at the next tick; two fit before the lease expires.
      this.redis.eval(RENEW_IF_OWNED_LUA, 1, key, token, CONNECTOR_REFRESH_LEASE_TTL_MS).catch((err: unknown) => this.logger.warn(`Connector refresh lease renewal failed: ${(err as Error).message}`));
    }, CONNECTOR_REFRESH_LEASE_TTL_MS / 3);
    timer.unref();
    return () => clearInterval(timer);
  }

  /**
   * Acquire the lease, waiting out a current holder within a bounded budget.
   * Returns false when we are proceeding WITHOUT the lease, because Redis is unavailable,
   * and an answer when `whileWaiting` has given one.
   */
  private async acquire<T>(key: string, token: string, secretRefId: string, { isEdit, whileWaiting }: { isEdit: boolean; whileWaiting?: () => Promise<T | undefined> }): Promise<boolean | { answer: T }> {
    const deadline = Date.now() + (isEdit ? CONNECTOR_REFRESH_LEASE_EDIT_WAIT_MS : CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS);
    let backoff = CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS;
    let contended = false;
    let holder: string | null | undefined;
    const ask = async (): Promise<{ answer: T } | undefined> => {
      const answer = await whileWaiting?.();
      return answer === undefined ? undefined : { answer };
    };

    for (;;) {
      let isOver: boolean;
      try {
        const got = await this.redis.eval(ACQUIRE_LUA, 2, key, `${key}:edit`, token, CONNECTOR_REFRESH_LEASE_TTL_MS, isEdit ? CONNECTOR_REFRESH_LEASE_EDIT_MARK_MS : '');
        if (got === 1) {
          if (contended) KFMetrics.connectorRefreshLeaseContended.add(1);
          return true;
        }
        const now = await this.redis.get(key);
        isOver = holder !== undefined && now !== holder;
        holder = now;
      } catch (err) {
        KFMetrics.connectorRefreshLeaseDegraded.add(1);
        this.logger.warn(`Connector refresh lease Redis error — resolving credentials WITHOUT the single-flight lease (pre-lease behaviour): ${(err as Error).message}`, { secretRefId });
        // The SET can have been carried out all the same, or be carried out later: then nobody would release it (svc-030-04).
        void this.release(key, token);
        return false;
      }

      contended = true;
      const isLate = Date.now() >= deadline;
      const got = isOver || isLate ? await ask() : undefined;
      if (got) return got;
      if (isLate) {
        KFMetrics.connectorRefreshLeaseDegraded.add(1);
        this.logger.warn('Connector refresh lease not acquired within its wait budget — another run is still renewing this token', { secretRefId });
        throw new ServiceUnavailableException({ code: 'CREDENTIALS_BEING_RENEWED', message: 'Another run is renewing the access token of this connection. Try again in a moment.', retryAfterSeconds: 5 });
      }

      // Re-acquire rather than merely waiting for the key to disappear: two
      // waiters woken by the same release must not both proceed.
      await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
      backoff = Math.min(backoff * 2, CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS);
    }
  }

  /** True also without an answer from Redis: then the write goes on as it does without a lease. */
  private async isOwned(key: string, token: string): Promise<boolean> {
    try {
      return (await this.redis.get(key)) === token;
    } catch {
      return true;
    }
  }

  private async release(key: string, token: string): Promise<void> {
    try {
      await this.redis.eval(RELEASE_IF_OWNED_LUA, 1, key, token);
    } catch (err) {
      // Logged, never thrown: the work is already done and its result is the
      // caller's answer. A leaked lease self-heals when its TTL elapses.
      this.logger.warn(`Connector refresh lease release failed — it will expire on its own in ${CONNECTOR_REFRESH_LEASE_TTL_MS}ms: ${(err as Error).message}`);
    }
  }
}
