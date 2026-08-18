import type { Redis } from 'ioredis';
import { createSharedRedisClient } from './shared.module.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from './shared.constants.js';

/**
 * RES-SVC-1 regression cover for the `SHARED_REDIS_CLIENT` configuration.
 *
 * The bug this pins: with `maxRetriesPerRequest: null` and no `commandTimeout`,
 * a command issued while Redis is unreachable is pushed onto ioredis' offline
 * queue and its promise never settles. Every caller of this client (the global
 * throttler on EVERY request, both internal-auth guards, the OAuth throttle)
 * then hangs instead of failing, and their fail-open `catch` blocks — which all
 * catch a *rejection* — become dead code.
 *
 * `127.0.0.1:1` is a closed port, so no infrastructure is required: the client
 * can never connect, which is exactly the condition under test.
 */
const UNREACHABLE_URL = 'redis://127.0.0.1:1';

/**
 * ioredis' connector arms a `disconnectTimeout` (12s by default) fallback timer
 * inside `disconnect()` and clears it only when the underlying socket emits
 * 'close'. A socket that already died of ECONNREFUSED never emits it again, so
 * the timer would outlive the suite and keep the jest worker alive. Destroy the
 * socket ourselves — or re-emit 'close' if it is already destroyed — so the
 * teardown leaves no open handle.
 */
async function closeQuietly(client: Redis): Promise<void> {
  const stream = (client as unknown as { stream?: { destroyed?: boolean; destroy?: () => void; emit: (e: string) => void } }).stream;
  client.disconnect();
  if (stream?.destroyed) stream.emit('close');
  else stream?.destroy?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('createSharedRedisClient', () => {
  const originalUrl = process.env.REDIS_URL;
  let client: Redis | undefined;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    // The factory logs reconnect errors through console.warn by design; silence
    // the flood a permanently-unreachable target produces.
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (client) await closeQuietly(client);
    client = undefined;
    if (originalUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalUrl;
    warnSpy.mockRestore();
  });

  it('sets a commandTimeout so queued commands can never hang forever', () => {
    process.env.REDIS_URL = UNREACHABLE_URL;
    client = createSharedRedisClient();
    // Asserted as a real bound, not just "whatever the constant says" — an
    // absent/zero commandTimeout is the exact regression under test.
    expect(typeof SHARED_REDIS_COMMAND_TIMEOUT_MS).toBe('number');
    expect(SHARED_REDIS_COMMAND_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SHARED_REDIS_COMMAND_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(client.options.commandTimeout).toBe(SHARED_REDIS_COMMAND_TIMEOUT_MS);
    // The two options that make the timeout load-bearing rather than redundant:
    // without maxRetriesPerRequest:null ioredis would flush the queue itself,
    // and the offline queue is what parks the command in the first place.
    expect(client.options.maxRetriesPerRequest).toBeNull();
    expect(client.options.enableOfflineQueue).toBe(true);
  });

  it('REJECTS an awaited command while Redis is unreachable instead of hanging', async () => {
    process.env.REDIS_URL = UNREACHABLE_URL;
    client = createSharedRedisClient();

    const started = Date.now();
    // This is the exact call shape InternalRunnerGuard makes for its nonce.
    await expect(client.set('kf:test:res-svc-1', '1', 'EX', 31, 'NX')).rejects.toThrow(/timed out/i);
    // Bounded by the configured deadline, with generous slack for CI scheduling.
    expect(Date.now() - started).toBeLessThan(SHARED_REDIS_COMMAND_TIMEOUT_MS * 3);
  }, 20_000);

  it('attaches an error listener so reconnect failures never become unhandled events', () => {
    process.env.REDIS_URL = UNREACHABLE_URL;
    client = createSharedRedisClient();
    expect(client.listenerCount('error')).toBeGreaterThan(0);
  });
});
