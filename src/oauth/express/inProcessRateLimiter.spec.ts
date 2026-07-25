import { InProcessRateLimiter } from './inProcessRateLimiter.js';

/**
 * Unit tests for the per-pod fixed-window fallback limiter (SVC-SEC-008). A
 * fake clock makes window expiry deterministic; `maxKeys` is set small to
 * exercise the memory bound without spraying thousands of keys.
 */
describe('InProcessRateLimiter', () => {
  let now: number;
  const clock = (): number => now;

  beforeEach(() => {
    now = 1_000_000;
  });

  it('allows up to the limit within a window, then reports limited', () => {
    const limiter = new InProcessRateLimiter({ now: clock });
    for (let i = 0; i < 5; i++) {
      expect(limiter.hit('register:1.2.3.4', 5, 60_000)).toBe(false);
    }
    expect(limiter.hit('register:1.2.3.4', 5, 60_000)).toBe(true);
    expect(limiter.hit('register:1.2.3.4', 5, 60_000)).toBe(true);
  });

  it('keys are independent buckets', () => {
    const limiter = new InProcessRateLimiter({ now: clock });
    for (let i = 0; i < 5; i++) limiter.hit('register:1.1.1.1', 5, 60_000);
    // A different IP starts fresh even though the first IP is now over its cap.
    expect(limiter.hit('register:2.2.2.2', 5, 60_000)).toBe(false);
  });

  it('resets the window after windowMs elapses', () => {
    const limiter = new InProcessRateLimiter({ now: clock });
    for (let i = 0; i < 5; i++) limiter.hit('token:9.9.9.9', 5, 60_000);
    expect(limiter.hit('token:9.9.9.9', 5, 60_000)).toBe(true);

    now += 60_000; // window boundary reached
    expect(limiter.hit('token:9.9.9.9', 5, 60_000)).toBe(false);
  });

  it('bounds memory: the tracked-key count never exceeds maxKeys', () => {
    const limiter = new InProcessRateLimiter({ now: clock, maxKeys: 10 });
    for (let i = 0; i < 1000; i++) {
      limiter.hit(`register:10.0.0.${i}`, 5, 60_000);
    }
    expect(limiter.size).toBeLessThanOrEqual(10);
  });

  it('reclaims expired windows at capacity instead of evicting live ones', () => {
    const limiter = new InProcessRateLimiter({ now: clock, maxKeys: 3 });
    limiter.hit('a', 5, 60_000);
    limiter.hit('b', 5, 60_000);
    limiter.hit('c', 5, 60_000);
    expect(limiter.size).toBe(3);

    now += 60_000; // all three windows expire
    limiter.hit('d', 5, 60_000); // at capacity → expired entries are swept and reclaimed
    expect(limiter.size).toBe(1);
  });
});
