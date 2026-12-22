import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { KFMetrics } from '../../../shared/metrics/kfMetrics.js';
import { CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS, CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS, CONNECTOR_REFRESH_LEASE_TTL_MS, CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS, connectorRefreshLeaseKey } from './refreshLease.constants.js';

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
 * WHY IT WRAPS THE WHOLE MATERIALISE, NOT THE REFRESH CALL
 * -------------------------------------------------------
 * The lease is taken in `ConnectorInstanceInternalService` around the entire
 * "read SecretRef → decrypt → parse → dispatch materialiser" block, so it is
 * VENDOR-AGNOSTIC: no materialiser knows it exists, no per-vendor arm can be
 * forgotten, and a vendor added tomorrow is covered by construction. That
 * placement is also what makes the loser's re-read correct — after waiting, the
 * loser re-executes the whole block, so it reads the SecretRef the winner just
 * wrote:
 *
 *   - a materialiser with an expiry gate (gusto, microsoft, zoom, …) now sees a
 *     freshly-valid `accessTokenExpiresAt` and returns without minting at all;
 *   - a materialiser that refreshes unconditionally mints against the CURRENT
 *     refresh token rather than the one the winner already spent, which is a
 *     legal sequential rotation instead of a double-spend.
 *
 * Both outcomes are correct, which is why the lease needs no knowledge of which
 * vendors refresh.
 *
 * DEGRADED MODE — FAIL-OPEN, DELIBERATE
 * -------------------------------------
 * Any Redis error (and an exhausted wait budget) proceeds WITHOUT the lease
 * rather than failing the resolve. Credential resolution sits on the run
 * critical path: failing it closed would convert a Redis blip into every
 * connector-using flow run failing, to prevent a race whose worst case today is
 * one run failing with a re-authorize message. The exposure while degraded is
 * exactly the pre-lease behaviour. `kf.connector_refresh_lease.degraded_total`
 * makes a sustained outage alertable rather than silent.
 */
@Injectable()
export class ConnectorRefreshLeaseService {
  private readonly logger = new Logger(ConnectorRefreshLeaseService.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Run `work` with at most one concurrent execution per SecretRef
   * across the whole cluster.
   *
   * `work` is ALWAYS executed — the lease decides whether it runs alone, not
   * whether it runs. Callers therefore need no fallback path, and a caller that
   * re-reads its inputs inside `work` (as the credential resolver does) gets the
   * winner's freshly-written state for free.
   *
   * A server that stands still longer than the lease lives can wake up beside its
   * successor. `work` must therefore ask `stillLeased` just before it writes.
   */
  async runExclusive<T>(secretRefId: string, work: (stillLeased: StillLeased) => Promise<T>): Promise<T> {
    const key = connectorRefreshLeaseKey(secretRefId);
    // Fencing token: proves at release time that the lease we are dropping is
    // still the one we took, and not a successor's after an overrun expiry.
    const token = randomUUID();
    const acquired = await this.acquire(key, token, secretRefId);
    const stopRenewing = acquired ? this.keepRenewing(key, token) : undefined;

    try {
      return await work(() => (acquired ? this.isOwned(key, token) : Promise.resolve(true)));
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
    const until = Date.now() + CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS;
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
   * Returns false when we are proceeding WITHOUT the lease — either Redis is
   * unavailable or the holder outlasted the budget.
   */
  private async acquire(key: string, token: string, secretRefId: string): Promise<boolean> {
    const deadline = Date.now() + CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS;
    let backoff = CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS;
    let contended = false;

    for (;;) {
      try {
        const set = await this.redis.set(key, token, 'PX', CONNECTOR_REFRESH_LEASE_TTL_MS, 'NX');
        if (set === 'OK') {
          if (contended) KFMetrics.connectorRefreshLeaseContended.add(1);
          return true;
        }
      } catch (err) {
        KFMetrics.connectorRefreshLeaseDegraded.add(1);
        this.logger.warn(`Connector refresh lease Redis error — resolving credentials WITHOUT the single-flight lease (pre-lease behaviour): ${(err as Error).message}`, { secretRefId });
        return false;
      }

      contended = true;
      if (Date.now() >= deadline) {
        // The holder outlasted the budget. Waiting longer would trade a rare
        // double-refresh for a certain run-start stall, so proceed lock-free
        // and make the event visible.
        KFMetrics.connectorRefreshLeaseDegraded.add(1);
        this.logger.warn('Connector refresh lease not acquired within its wait budget — resolving credentials WITHOUT it; a concurrent token refresh is possible', { secretRefId });
        return false;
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
