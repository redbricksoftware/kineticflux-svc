import type { Redis } from 'ioredis';

/**
 * RES-SVC-11r — the `WEBHOOK_CB_ENABLED=false` escape hatch.
 *
 * Its own file because the config constants are read at module-evaluation time
 * and jest gives each spec file its own module registry: this is the only way
 * to observe the module graph as it would be built in a process booted with the
 * breaker off. The env is set before the dynamic imports below — static imports
 * are hoisted and evaluated first, so nothing here may statically import the
 * service or its config.
 */
process.env.WEBHOOK_CB_ENABLED = 'false';

const { WebhookCircuitBreakerService } = await import('./webhookCircuitBreaker.service.js');
const { WEBHOOK_CB_ENABLED } = await import('./webhookCircuitBreaker.js');

describe('WebhookCircuitBreakerService with WEBHOOK_CB_ENABLED=false', () => {
  const redis = {
    exists: jest.fn(() => Promise.resolve(1)),
    set: jest.fn(() => Promise.resolve('OK')),
    del: jest.fn(() => Promise.resolve(2)),
    pexpire: jest.fn(() => Promise.resolve(1)),
    eval: jest.fn(() => Promise.resolve(99)),
  };
  const svc = new WebhookCircuitBreakerService(redis as unknown as Redis);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads the flag off the env', () => {
    expect(WEBHOOK_CB_ENABLED).toBe(false);
  });

  it('always reports closed, even with an open marker sitting in Redis', async () => {
    // `exists` is stubbed to 1 — a leftover marker from before the switch was
    // thrown must not keep deferring deliveries.
    await expect(svc.isOpen('down.example.com')).resolves.toBe(false);
    expect(redis.exists).not.toHaveBeenCalled();
  });

  it('records nothing — no counter, no marker, not one Redis round-trip', async () => {
    await svc.recordFailure('down.example.com');
    await svc.recordSuccess('down.example.com');
    expect(redis.eval).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
    expect(redis.pexpire).not.toHaveBeenCalled();
  });
});
