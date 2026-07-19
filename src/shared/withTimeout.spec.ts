import { withTimeout } from './withTimeout.js';

describe('withTimeout', () => {
  afterEach(() => jest.useRealTimers());

  it('resolves with the original value when it settles before the deadline', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1_000, () => 'timeout')).resolves.toBe('ok');
  });

  it('resolves with onTimeout() when the wrapped promise never settles', async () => {
    jest.useFakeTimers();
    const p = withTimeout<string>(new Promise<string>(() => {}), 3_000, () => 'degraded');
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(p).resolves.toBe('degraded');
  });

  it('propagates a rejection from the wrapped promise (caller appends .catch)', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1_000, () => 'x')).rejects.toThrow('boom');
  });
});
