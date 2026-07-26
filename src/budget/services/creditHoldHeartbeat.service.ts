import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { BudgetGate } from './budgetGate.service.js';

/**
 * Default tick. token-svc's `CREDIT_RESERVATION_MAX_HOLD_MS` defaults to 15
 * minutes, so a 5-minute tick gives a hold two chances to be renewed before the
 * reaper is entitled to it. If ops lowers that token-svc value, lower this one
 * too — the coupling is operational, not enforced, because svc has no way to
 * read token-svc's configuration.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
/** Below this a heartbeat is just load on token-svc; the TTL is minutes, not seconds. */
export const MIN_HEARTBEAT_INTERVAL_MS = 10 * 1000;
/** Above this a single missed tick can outlive a 15-minute TTL. */
export const MAX_HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;

const INTERVAL_ENV = 'CREDIT_HOLD_HEARTBEAT_INTERVAL_MS';

/**
 * A running heartbeat. `isAlive()` is the signal the holder settles on:
 *
 *  - `true`  — no tick has proven otherwise. Name the hold on the usage POST /
 *    consume it / release it as normal.
 *  - `false` — a tick got `expired` or `noop`. token-svc has handed the
 *    capacity back and it may already belong to another reservation, so the
 *    holder must RE-GATE and must NOT put this id on a usage POST.
 *
 * `stop()` does not change `isAlive()`: stopping is the holder saying "I'm
 * done", which says nothing about whether the hold survived.
 */
export interface CreditHoldHandle {
  readonly reservationId: string;
  isAlive(): boolean;
  stop(): void;
}

interface LiveHold {
  timer: NodeJS.Timeout;
  alive: boolean;
  inFlight: boolean;
}

/**
 * WS-D/R4 item 1 — keeps live credit holds alive for the duration of the work
 * they gate, via `POST /v1/admin/organizations/:orgId/credit/extend`.
 *
 * ── Why the timer lives HERE, in-process, per hold ────────────────────────
 * A credit reservation id exists nowhere durable in svc: `BudgetGate.reserve`
 * hands it back as a value and the holder keeps it in a stack local or a lease
 * object for the life of one in-process operation. A cross-pod cron sweeper —
 * the shape svc uses for anything it must survive a restart — would need to
 * read the live holds out of a table, and there is no such table. So the timer
 * is owned by whoever owns the id, and dies with it.
 *
 * That is the correct trade, not a limitation worked around: if the pod holding
 * the reservation dies, the work it was gating died with it, and token-svc's
 * max-hold TTL is exactly the right mechanism to reclaim the orphan. A durable
 * heartbeat would keep a dead run's capacity held until someone noticed.
 *
 * ── What happens when extend fails ────────────────────────────────────────
 * Nothing fatal, ever. `BudgetGate.extendCredits` already swallows transport
 * failures into `'unknown'`, and this service treats `'unknown'` as "try again
 * next tick" rather than as evidence about the hold. Only an explicit `expired`
 * or `noop` from a healthy token-svc stops the heartbeat and flips the handle
 * dead. The worst case of a sustained token-svc outage is that the hold lapses
 * on its TTL, which the settlement path detects and re-gates.
 *
 * ── Idempotency ───────────────────────────────────────────────────────────
 * `extend` carries no idempotency key and needs none: the reservation id IS the
 * key, and the call is idempotent by state machine (it only slides `expiresAt`
 * forward, and cannot revive a hold that already expired). Overlapping ticks
 * are therefore harmless, but pointless — a slow extend suppresses the ticks
 * that land while it is in flight rather than queueing them behind it.
 */
@Injectable()
export class CreditHoldHeartbeat implements OnModuleDestroy {
  private readonly log = new Logger(CreditHoldHeartbeat.name);
  private readonly live = new Set<LiveHold>();

  constructor(private readonly gate: BudgetGate) {}

  /**
   * Begin heartbeating `reservationId`. The first extend fires one interval
   * from now — the hold was just taken, so it has a full TTL in hand.
   *
   * The caller MUST `stop()` the returned handle when the work settles;
   * {@link withHeartbeat} does that for you and is the preferred entry point.
   */
  start(orgId: string, reservationId: string): CreditHoldHandle {
    const intervalMs = this.intervalMs();
    const hold: LiveHold = { timer: undefined as unknown as NodeJS.Timeout, alive: true, inFlight: false };

    hold.timer = setInterval(() => void this.tick(orgId, reservationId, hold), intervalMs);
    // Never let a heartbeat hold the process open at shutdown.
    hold.timer.unref?.();
    this.live.add(hold);

    return {
      reservationId,
      isAlive: () => hold.alive,
      stop: () => this.stop(hold),
    };
  }

  /**
   * Run `work` with `reservationId` heartbeated for its duration, then stop.
   *
   * Returns the work's result alongside `holdAlive`, which is the caller's
   * settlement instruction: `false` means the hold died mid-work, so do NOT put
   * it on a usage POST (billing against a reclaimed reservation charges a hold
   * that may already belong to someone else) — re-gate instead.
   *
   * A null `reservationId` (unconfigured org, or a fail-open reserve) starts no
   * timer and reports `holdAlive: false`, because there is no hold to name.
   */
  async withHeartbeat<T>(orgId: string, reservationId: string | null, work: () => Promise<T>): Promise<{ result: T; holdAlive: boolean }> {
    if (!reservationId) return { result: await work(), holdAlive: false };

    const handle = this.start(orgId, reservationId);
    try {
      const result = await work();
      return { result, holdAlive: handle.isAlive() };
    } finally {
      handle.stop();
    }
  }

  onModuleDestroy(): void {
    for (const hold of [...this.live]) this.stop(hold);
  }

  private stop(hold: LiveHold): void {
    if (!this.live.delete(hold)) return;
    clearInterval(hold.timer);
  }

  private async tick(orgId: string, reservationId: string, hold: LiveHold): Promise<void> {
    // A tick that lands while the previous extend is still in flight is dropped,
    // not queued: token-svc is evidently slow, and piling on helps nobody.
    if (hold.inFlight || !this.live.has(hold)) return;
    hold.inFlight = true;
    try {
      const status = await this.gate.extendCredits(orgId, reservationId);
      if (status === 'extended' || status === 'unknown') return;

      // `expired` (reaped) or `noop` (unknown/released/consumed): either way
      // there is nothing left to keep alive, and the holder needs to know.
      hold.alive = false;
      this.stop(hold);
      this.log.warn(`credit hold ${reservationId} for org=${orgId} is no longer held (extend reported "${status}") — heartbeat stopped; the holder must re-gate rather than charge against it`);
    } catch (err) {
      // extendCredits is not supposed to throw, but an interval callback must
      // never turn into an unhandled rejection.
      this.log.warn(`credit heartbeat tick threw for org=${orgId} reservationId=${reservationId}: ${err instanceof Error ? err.message : String(err)} — will retry next tick`);
    } finally {
      hold.inFlight = false;
    }
  }

  /**
   * Read at START time, not module load, so ops can retune without a redeploy
   * (same posture as the auto-diagnosis kill switch). An unparseable or
   * non-positive value falls back to the default rather than disabling the
   * heartbeat — a silently-disabled heartbeat is the failure this whole service
   * exists to prevent.
   */
  private intervalMs(): number {
    const raw = Number(process.env[INTERVAL_ENV]);
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_HEARTBEAT_INTERVAL_MS;
    return Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.max(MIN_HEARTBEAT_INTERVAL_MS, Math.trunc(raw)));
  }
}
