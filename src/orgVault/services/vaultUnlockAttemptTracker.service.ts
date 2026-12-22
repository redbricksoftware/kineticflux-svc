import { Injectable } from '@nestjs/common';

/**
 * Per-org consecutive-failure tracker for `POST /vault/verify-token`.
 *
 * `/verify-token` is the T_org *unlock oracle* — it tells the caller whether a
 * supplied token decrypts the org canary. Without a lockout an authenticated
 * attacker (or a compromised MANAGE_ORG_VAULT account) can mount an unbounded
 * online dictionary attack against T_org, the single secret that unlocks every
 * PHASE2 SecretRef for the org. The route-level `@Throttle` decorator caps
 * per-IP velocity; this tracker adds the application-level control the audit
 * asked for: after N consecutive failures within a sliding window the org is
 * locked out and EVERY subsequent verify short-circuits (no crypto, no oracle)
 * until the window elapses.
 *
 * State is in-process and per-pod — the same model the rest of the vault
 * subsystem already uses (K_derived itself lives only in `KDerivedCacheService`,
 * never in Redis/DB). An attacker brute-forcing one pod hits that pod's
 * lockout; the route `@Throttle` (and an upstream LB) bound the cross-pod fan-out.
 *
 * Audit ref: svc-secrets-vault-webhooks.md [HIGH] verify-token brute-force oracle.
 */

/** Max consecutive failures before the org is locked out. */
export const VAULT_VERIFY_MAX_FAILURES = 5;
/** Sliding window (ms) over which consecutive failures accumulate / the lockout holds. */
export const VAULT_VERIFY_LOCKOUT_WINDOW_MS = 15 * 60_000; // 15 minutes

interface AttemptSlot {
  /** Count of consecutive failures within the current window. */
  failures: number;
  /** Epoch-ms of the most recent failure. */
  lastFailureAt: number;
}

@Injectable()
export class VaultUnlockAttemptTrackerService {
  private readonly slots = new Map<string, AttemptSlot>();

  /**
   * True when the org is currently locked out (>= MAX_FAILURES consecutive
   * failures whose most recent one is still inside the window). A stale slot
   * whose window has elapsed is treated as not-locked and pruned, so the next
   * attempt starts a fresh window.
   *
   * `now` is injectable for deterministic tests.
   */
  isLockedOut(orgId: string, now: number = Date.now(), max: number = VAULT_VERIFY_MAX_FAILURES): boolean {
    const slot = this.slots.get(orgId);
    if (!slot) return false;
    if (now - slot.lastFailureAt >= VAULT_VERIFY_LOCKOUT_WINDOW_MS) {
      // Window elapsed — reset and allow a fresh attempt.
      this.slots.delete(orgId);
      return false;
    }
    return slot.failures >= max;
  }

  /**
   * Record a failed verify attempt. If the prior failure is outside the window
   * the counter restarts at 1; otherwise it increments. Returns the new count.
   */
  recordFailure(orgId: string, now: number = Date.now()): number {
    const slot = this.slots.get(orgId);
    if (!slot || now - slot.lastFailureAt >= VAULT_VERIFY_LOCKOUT_WINDOW_MS) {
      this.slots.set(orgId, { failures: 1, lastFailureAt: now });
      return 1;
    }
    slot.failures += 1;
    slot.lastFailureAt = now;
    return slot.failures;
  }

  /** Clear the failure counter for an org (called on a successful verify). */
  recordSuccess(orgId: string): void {
    this.slots.delete(orgId);
  }

  /** Drop all tracked state (test reset / not used in production paths). */
  clear(): void {
    this.slots.clear();
  }

  /** Remaining ms until the lockout lifts, or 0 if not locked out. */
  retryAfterMs(orgId: string, now: number = Date.now()): number {
    const slot = this.slots.get(orgId);
    if (!slot || slot.failures < VAULT_VERIFY_MAX_FAILURES) return 0;
    const elapsed = now - slot.lastFailureAt;
    return elapsed >= VAULT_VERIFY_LOCKOUT_WINDOW_MS ? 0 : VAULT_VERIFY_LOCKOUT_WINDOW_MS - elapsed;
  }
}
