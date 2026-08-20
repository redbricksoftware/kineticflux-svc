/**
 * `forceDisconnectClient` must be synchronous and must never hang or throw.
 *
 * SHUTDOWN-DRAIN-HANG: this replaced a `quit()`-racing `boundedQuit` after a
 * real chaos run proved that approach unreliable — `quit()`'s ioredis-internal
 * fast path only fires when the client's OWN offline queue is empty, which a
 * real app cannot guarantee (see the module doc). `disconnect()` is
 * unconditional and synchronous, so there is no timing behaviour left to pin
 * with fake timers — these specs just confirm the call happens and is fully
 * defensive (never throws even when the underlying client misbehaves).
 */
import type { Redis } from 'ioredis';
import { forceDisconnectClient } from './redisShutdownGuard.js';

function fakeRedis(disconnect: () => void): Redis {
  return { disconnect } as unknown as Redis;
}

describe('forceDisconnectClient', () => {
  it('calls disconnect() on the client', () => {
    const disconnect = jest.fn();
    forceDisconnectClient(fakeRedis(disconnect), 'TEST_CLIENT');
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('returns synchronously — no promise, nothing to await', () => {
    const client = fakeRedis(() => undefined);
    const result = forceDisconnectClient(client, 'TEST_CLIENT');
    expect(result).toBeUndefined();
  });

  it('does not throw when disconnect() itself throws — logs and returns', () => {
    const client = fakeRedis(() => {
      throw new Error('boom');
    });
    expect(() => forceDisconnectClient(client, 'TEST_CLIENT')).not.toThrow();
  });
});
