import {
  VaultUnlockAttemptTrackerService,
  VAULT_VERIFY_MAX_FAILURES,
  VAULT_VERIFY_LOCKOUT_WINDOW_MS,
} from './vaultUnlockAttemptTracker.service.js';

describe('VaultUnlockAttemptTrackerService', () => {
  const ORG = 'org-1';
  let tracker: VaultUnlockAttemptTrackerService;

  beforeEach(() => {
    tracker = new VaultUnlockAttemptTrackerService();
  });

  it('is not locked out for an org with no failures', () => {
    expect(tracker.isLockedOut(ORG, 1000)).toBe(false);
  });

  it('does NOT lock out until MAX_FAILURES consecutive failures accrue', () => {
    for (let i = 1; i < VAULT_VERIFY_MAX_FAILURES; i++) {
      tracker.recordFailure(ORG, 1000);
      expect(tracker.isLockedOut(ORG, 1000)).toBe(false);
    }
    // The MAX_FAILURES-th failure trips the lockout.
    tracker.recordFailure(ORG, 1000);
    expect(tracker.isLockedOut(ORG, 1000)).toBe(true);
  });

  it('a successful verify resets the counter so the org is no longer locked out', () => {
    for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) tracker.recordFailure(ORG, 1000);
    expect(tracker.isLockedOut(ORG, 1000)).toBe(true);

    tracker.recordSuccess(ORG);
    expect(tracker.isLockedOut(ORG, 1000)).toBe(false);
  });

  it('lockout lifts once the sliding window elapses', () => {
    for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) tracker.recordFailure(ORG, 1000);
    expect(tracker.isLockedOut(ORG, 1000)).toBe(true);

    // Still locked just before the window edge.
    expect(tracker.isLockedOut(ORG, 1000 + VAULT_VERIFY_LOCKOUT_WINDOW_MS - 1)).toBe(true);
    // Lifted exactly at the window edge.
    expect(tracker.isLockedOut(ORG, 1000 + VAULT_VERIFY_LOCKOUT_WINDOW_MS)).toBe(false);
  });

  it('failures outside the window restart the counter rather than accumulate', () => {
    tracker.recordFailure(ORG, 1000);
    // Next failure is past the window — counter restarts at 1, not 2.
    const count = tracker.recordFailure(ORG, 1000 + VAULT_VERIFY_LOCKOUT_WINDOW_MS + 1);
    expect(count).toBe(1);
    expect(tracker.isLockedOut(ORG, 1000 + VAULT_VERIFY_LOCKOUT_WINDOW_MS + 1)).toBe(false);
  });

  it('tracks orgs independently — one org locked does not lock another', () => {
    for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) tracker.recordFailure('org-a', 1000);
    expect(tracker.isLockedOut('org-a', 1000)).toBe(true);
    expect(tracker.isLockedOut('org-b', 1000)).toBe(false);
  });

  it('retryAfterMs is 0 when not locked and positive while locked', () => {
    expect(tracker.retryAfterMs(ORG, 1000)).toBe(0);
    for (let i = 0; i < VAULT_VERIFY_MAX_FAILURES; i++) tracker.recordFailure(ORG, 1000);
    expect(tracker.retryAfterMs(ORG, 1000)).toBe(VAULT_VERIFY_LOCKOUT_WINDOW_MS);
  });
});
