import { jest as jestEsm } from '@jest/globals';
import type { Redis } from 'ioredis';

/**
 * RES-SVC-11r — the breaker's own state machine, isolated from BullMQ.
 *
 * `debitOrgTokenBucket` is mocked so the failure count is a dial this file can
 * turn directly; its Lua is already pinned against a real Redis in
 * `shared/rateLimit/orgTokenBucket.int-spec.ts`, and re-testing it here would
 * only re-test someone else's code. What is NOT mocked is anything about the
 * trip/half-open transitions or the fail-open policy — those are this file's
 * subject.
 */
const bucket = { debitOrgTokenBucket: jest.fn(() => Promise.resolve(1)) };
jestEsm.unstable_mockModule('../../shared/rateLimit/orgTokenBucket.js', () => bucket);

const metrics = { add: jest.fn() };
jestEsm.unstable_mockModule('../../shared/metrics/kfMetrics.js', () => ({
  KFMetrics: { webhookCbTripped: metrics },
}));

const { WebhookCircuitBreakerService } = await import('./webhookCircuitBreaker.service.js');
const { WEBHOOK_CB_COOLDOWN_MS, WEBHOOK_CB_THRESHOLD, WEBHOOK_CB_WINDOW_MS, isHostFailureStatus, webhookCircuitBreakerKey, webhookCircuitBreakerOpenKey } = await import('./webhookCircuitBreaker.js');

const HOST = 'org-1:hooks.example.com';
const COUNTER_KEY = webhookCircuitBreakerKey(HOST);
const OPEN_KEY = webhookCircuitBreakerOpenKey(HOST);

type MockRedis = {
  exists: jest.Mock;
  set: jest.Mock;
  del: jest.Mock;
  pexpire: jest.Mock;
};

function makeRedis(): MockRedis {
  return {
    exists: jest.fn(() => Promise.resolve(0)),
    set: jest.fn(() => Promise.resolve('OK')),
    del: jest.fn(() => Promise.resolve(2)),
    pexpire: jest.fn(() => Promise.resolve(1)),
  };
}

function makeService(redis: MockRedis): InstanceType<typeof WebhookCircuitBreakerService> {
  return new WebhookCircuitBreakerService(redis as unknown as Redis);
}

describe('WebhookCircuitBreakerService.targetOf', () => {
  const svc = makeService(makeRedis());

  it('lowercases the host so casing variants share one breaker', () => {
    expect(svc.targetOf('org-1', 'https://Hooks.EXAMPLE.com/path')).toBe('org-1:hooks.example.com');
  });

  it('ignores port, path, query and userinfo — a host that is down is down on every endpoint it serves', () => {
    expect(svc.targetOf('org-1', 'https://user:pw@hooks.example.com:8443/a/b?token=x')).toBe('org-1:hooks.example.com');
  });

  it('keeps organizations apart that share a host (svc-121-05)', () => {
    expect(svc.targetOf('org-2', 'https://hooks.example.com/a')).not.toBe(svc.targetOf('org-1', 'https://hooks.example.com/a'));
  });

  it('returns null for an unparseable URL rather than inventing a key', () => {
    expect(svc.targetOf('org-1', 'not a url')).toBeNull();
  });
});

describe('WebhookCircuitBreakerService.isOpen', () => {
  let redis: MockRedis;
  let svc: InstanceType<typeof WebhookCircuitBreakerService>;

  beforeEach(() => {
    jest.clearAllMocks();
    redis = makeRedis();
    svc = makeService(redis);
  });

  it('is closed when no open marker exists', async () => {
    redis.exists.mockResolvedValueOnce(0);
    await expect(svc.isOpen(HOST)).resolves.toBe(false);
    expect(redis.exists).toHaveBeenCalledWith(OPEN_KEY);
  });

  it('is open while the marker is present', async () => {
    redis.exists.mockResolvedValueOnce(1);
    await expect(svc.isOpen(HOST)).resolves.toBe(true);
  });

  it('FAILS OPEN on a Redis error — an unavailable breaker must never block a delivery', async () => {
    redis.exists.mockRejectedValueOnce(new Error('Command timed out'));
    await expect(svc.isOpen(HOST)).resolves.toBe(false);
  });
});

describe('WebhookCircuitBreakerService.recordFailure', () => {
  let redis: MockRedis;
  let svc: InstanceType<typeof WebhookCircuitBreakerService>;

  beforeEach(() => {
    jest.clearAllMocks();
    redis = makeRedis();
    svc = makeService(redis);
    bucket.debitOrgTokenBucket.mockResolvedValue(1);
  });

  it('increments the windowed counter by one, in seconds', async () => {
    await svc.recordFailure(HOST);
    expect(bucket.debitOrgTokenBucket).toHaveBeenCalledWith(redis, COUNTER_KEY, 1, Math.ceil(WEBHOOK_CB_WINDOW_MS / 1000));
  });

  it('does not trip below the threshold', async () => {
    bucket.debitOrgTokenBucket.mockResolvedValueOnce(WEBHOOK_CB_THRESHOLD - 1);
    await svc.recordFailure(HOST);
    expect(redis.set).not.toHaveBeenCalled();
    expect(metrics.add).not.toHaveBeenCalled();
  });

  it('trips exactly at the threshold, arming the marker with SET NX PX cooldown', async () => {
    bucket.debitOrgTokenBucket.mockResolvedValueOnce(WEBHOOK_CB_THRESHOLD);
    await svc.recordFailure(HOST);
    // NX is what makes the transition single-winner across replicas; PX is what
    // makes the cooldown expire into half-open instead of latching open.
    expect(redis.set).toHaveBeenCalledWith(OPEN_KEY, '1', 'PX', WEBHOOK_CB_COOLDOWN_MS, 'NX');
    expect(metrics.add).toHaveBeenCalledWith(1, { host: 'hooks.example.com' });
  });

  it('re-arms the counter window ON THE TRIP, so a host that stays down cannot fall out of the open/half-open cycle', async () => {
    // Without this the counter lapses mid-outage, the breaker silently closes,
    // and the dead host earns another THRESHOLD attempts before tripping again.
    bucket.debitOrgTokenBucket.mockResolvedValueOnce(WEBHOOK_CB_THRESHOLD);
    await svc.recordFailure(HOST);
    expect(redis.pexpire).toHaveBeenCalledWith(COUNTER_KEY, WEBHOOK_CB_WINDOW_MS);
  });

  it('does NOT re-arm on a sub-threshold failure — an occasional failure must still let the window roll', async () => {
    bucket.debitOrgTokenBucket.mockResolvedValueOnce(WEBHOOK_CB_THRESHOLD - 1);
    await svc.recordFailure(HOST);
    expect(redis.pexpire).not.toHaveBeenCalled();
  });

  it('does NOT re-arm when another caller already owns the open marker', async () => {
    bucket.debitOrgTokenBucket.mockResolvedValueOnce(WEBHOOK_CB_THRESHOLD + 1);
    redis.set.mockResolvedValueOnce(null);
    await svc.recordFailure(HOST);
    expect(redis.pexpire).not.toHaveBeenCalled();
  });

  it('counts the trip TRANSITION once, not once per job that piles onto an open host', async () => {
    // The marker already exists, so the NX loses: another job (or another
    // replica) already logged this trip.
    bucket.debitOrgTokenBucket.mockResolvedValue(WEBHOOK_CB_THRESHOLD + 7);
    redis.set.mockResolvedValue(null);
    await svc.recordFailure(HOST);
    await svc.recordFailure(HOST);
    expect(redis.set).toHaveBeenCalledTimes(2);
    expect(metrics.add).not.toHaveBeenCalled();
  });

  it('re-trips after a failed half-open probe — the marker expired, so the NX wins again', async () => {
    bucket.debitOrgTokenBucket.mockResolvedValue(WEBHOOK_CB_THRESHOLD + 1);
    redis.set.mockResolvedValueOnce(null).mockResolvedValueOnce('OK');
    await svc.recordFailure(HOST);
    await svc.recordFailure(HOST);
    // A re-trip is a genuinely new event and is counted as one.
    expect(metrics.add).toHaveBeenCalledTimes(1);
  });

  it('FAILS OPEN when the counter write throws — degrades to no breaker, never to a thrown delivery', async () => {
    bucket.debitOrgTokenBucket.mockRejectedValueOnce(new Error('Command timed out'));
    await expect(svc.recordFailure(HOST)).resolves.toBeUndefined();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('FAILS OPEN when arming the marker throws', async () => {
    bucket.debitOrgTokenBucket.mockResolvedValueOnce(WEBHOOK_CB_THRESHOLD);
    redis.set.mockRejectedValueOnce(new Error('READONLY'));
    await expect(svc.recordFailure(HOST)).resolves.toBeUndefined();
  });
});

describe('WebhookCircuitBreakerService.recordSuccess', () => {
  let redis: MockRedis;
  let svc: InstanceType<typeof WebhookCircuitBreakerService>;

  beforeEach(() => {
    jest.clearAllMocks();
    redis = makeRedis();
    svc = makeService(redis);
  });

  it('clears BOTH keys — a successful probe closes the breaker AND forgets the window', async () => {
    // Dropping only the marker would leave the counter at/over threshold, so the
    // very next failure would re-trip instantly instead of spending a fresh
    // window's worth of evidence.
    await svc.recordSuccess(HOST);
    expect(redis.del).toHaveBeenCalledWith(COUNTER_KEY, OPEN_KEY);
  });

  it('swallows a Redis error — the delivery already succeeded', async () => {
    redis.del.mockRejectedValueOnce(new Error('Command timed out'));
    await expect(svc.recordSuccess(HOST)).resolves.toBeUndefined();
  });
});

describe('WebhookCircuitBreakerService.cooldownDelayMs', () => {
  const svc = makeService(makeRedis());

  it('never wakes a job before the marker can have expired, and never later than 1.5× the cooldown', () => {
    // The floor is load-bearing: waking early only burns another defer cycle.
    const samples = Array.from({ length: 200 }, () => svc.cooldownDelayMs());
    for (const d of samples) {
      expect(d).toBeGreaterThanOrEqual(WEBHOOK_CB_COOLDOWN_MS);
      expect(d).toBeLessThanOrEqual(WEBHOOK_CB_COOLDOWN_MS * 1.5);
    }
  });

  it('is jittered, so N jobs deferred together do not stampede the half-open probe as one herd', () => {
    const samples = new Set(Array.from({ length: 200 }, () => svc.cooldownDelayMs()));
    expect(samples.size).toBeGreaterThan(1);
  });
});

describe('isHostFailureStatus', () => {
  it.each([500, 502, 503, 504, 429, 408])('counts %i as host-unhealthy', (status) => {
    expect(isHostFailureStatus(status)).toBe(true);
  });

  it.each([200, 201, 204, 301, 400, 401, 403, 404, 409, 422])('does not count %i', (status) => {
    // 4xx especially: the host answered, so it is up — and the breaker is
    // cross-tenant, so one org's rejected payload must not defer everyone else.
    expect(isHostFailureStatus(status)).toBe(false);
  });
});

// The WEBHOOK_CB_ENABLED=false kill switch needs the env flipped before the
// config module is first evaluated, which means a separate module registry —
// see webhookCircuitBreaker.disabled.spec.ts.
