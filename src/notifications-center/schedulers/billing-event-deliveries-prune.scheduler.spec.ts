import { DataSource } from 'typeorm';
import { CROSS_ORG_MARKER_RX, ORG_PREDICATE_RX, TENANT_SCOPED_TABLES } from '../../assist/guards/missing-org-filter.guard.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { BILLING_EVENT_DEDUPE_WINDOW_HOURS } from '../services/notification.service.js';
import { BillingEventDeliveriesPruneScheduler } from './billing-event-deliveries-prune.scheduler.js';

type DsMock = { query: jest.Mock };
type LockMock = { acquire: jest.Mock; release: jest.Mock };

function build(env: Record<string, string | undefined> = {}) {
  const previous = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const ds: DsMock = { query: jest.fn().mockResolvedValue({ rowCount: 0 }) };
  const lock: LockMock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };
  // Constructed AFTER the env is staged — retention is resolved once, in the ctor.
  const scheduler = new BillingEventDeliveriesPruneScheduler(ds as unknown as DataSource, lock as unknown as RedisLeaderLockService);

  process.env = previous;
  return { scheduler, ds, lock };
}

/** The interval literal the DELETE was parameterized with, e.g. '72 hours'. */
function intervalOf(ds: DsMock): string {
  return (ds.query.mock.calls[0] as [string, string[]])[1][0];
}

function sqlOf(ds: DsMock): string {
  return (ds.query.mock.calls[0] as [string])[0];
}

describe('BillingEventDeliveriesPruneScheduler (roulette 1-4)', () => {
  it('deletes claims older than the default 72h retention', async () => {
    const { scheduler, ds, lock } = build({ BILLING_EVENT_DELIVERIES_RETENTION_HOURS: undefined });

    await scheduler.run();

    expect(lock.acquire).toHaveBeenCalledTimes(1);
    expect(ds.query).toHaveBeenCalledTimes(1);
    expect(sqlOf(ds)).toMatch(/DELETE FROM "billing_event_deliveries"/);
    expect(sqlOf(ds)).toMatch(/"claimedAt" < now\(\) - \$1::interval/);
    expect(intervalOf(ds)).toBe('72 hours');
  });

  it('honors a longer retention from the environment', async () => {
    const { scheduler, ds } = build({ BILLING_EVENT_DELIVERIES_RETENTION_HOURS: '168' });

    await scheduler.run();

    expect(intervalOf(ds)).toBe('168 hours');
  });

  // ─── the safety property: retention can never undercut the dedupe window ───
  it('clamps a retention shorter than the dedupe window UP to the window — a shorter one would re-open suppressed duplicates', async () => {
    const { scheduler, ds } = build({ BILLING_EVENT_DELIVERIES_RETENTION_HOURS: '1' });

    await scheduler.run();

    // Pruning a 1h-old claim hands the next token-svc retry a clean slate: it
    // wins a fresh claim and re-notifies + re-emails a recipient who was
    // already told. The prune must not be able to do that, whatever the env says.
    expect(intervalOf(ds)).toBe(`${BILLING_EVENT_DEDUPE_WINDOW_HOURS} hours`);
  });

  it('ignores a garbage retention override rather than pruning everything', async () => {
    const { scheduler, ds } = build({ BILLING_EVENT_DELIVERIES_RETENTION_HOURS: 'not-a-number' });

    await scheduler.run();

    expect(intervalOf(ds)).toBe('72 hours');
  });

  it('carries the org-filter guard opt-out marker, since the sweep spans every org by design', async () => {
    const { scheduler, ds } = build();

    await scheduler.run();

    // Pinned against the guard's own exported contract, not a copied literal:
    // `billing_event_deliveries` is a registered tenant table, so without the
    // marker this DELETE throws MissingOrgFilterError in every non-prod env.
    expect(TENANT_SCOPED_TABLES).toContain('billing_event_deliveries');
    expect(CROSS_ORG_MARKER_RX.test(sqlOf(ds))).toBe(true);
    expect(ORG_PREDICATE_RX.test(sqlOf(ds))).toBe(false); // it really has no tenant predicate to fall back on
  });

  describe('leader lock (PATTERN-LEADERLOCK)', () => {
    it('does not delete anything when another replica holds the lock', async () => {
      const { scheduler, ds, lock } = build();
      lock.acquire.mockResolvedValueOnce(false);

      await scheduler.run();

      expect(ds.query).not.toHaveBeenCalled();
      // Nothing to release — releasing here would delete the peer's lock claim
      // attempt bookkeeping for a lock we never held.
      expect(lock.release).not.toHaveBeenCalled();
    });

    it('treats a Redis outage as "skip this tick", never as "proceed anyway"', async () => {
      const { scheduler, ds, lock } = build();
      lock.acquire.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(scheduler.run()).resolves.toBeUndefined();

      expect(ds.query).not.toHaveBeenCalled();
    });

    it('releases the lock and swallows the error when the DELETE fails', async () => {
      const { scheduler, ds, lock } = build();
      ds.query.mockRejectedValueOnce(new Error('deadlock detected'));

      // A throwing cron tick must not propagate — it would surface as an
      // unhandled rejection in the scheduler fiber — and must never leave the
      // lock held until its TTL lapses.
      await expect(scheduler.run()).resolves.toBeUndefined();
      expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it('releases the lock on the happy path too', async () => {
      const { scheduler, lock } = build();

      await scheduler.run();

      expect(lock.release).toHaveBeenCalledTimes(1);
      // Same key on both sides — releasing a different key would leave this
      // job's lock held until its TTL lapsed.
      expect((lock.acquire.mock.calls[0] as [string, number])[0]).toBe((lock.release.mock.calls[0] as [string])[0]);
    });
  });
});
