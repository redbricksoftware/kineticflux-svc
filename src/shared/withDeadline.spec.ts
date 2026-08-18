import { DeadlineExceededError, withDeadline } from './withDeadline.js';

describe('withDeadline', () => {
  it('passes the resolved value through when the promise wins', async () => {
    await expect(withDeadline(Promise.resolve('ok'), 1_000, 'op')).resolves.toBe('ok');
  });

  it('propagates the promise’s own rejection unchanged when it loses to nothing', async () => {
    await expect(withDeadline(Promise.reject(new Error('boom')), 1_000, 'op')).rejects.toThrow('boom');
  });

  it('rejects with DeadlineExceededError when the promise never settles', async () => {
    const never = new Promise<never>(() => {});
    const err = await withDeadline(never, 20, 'queue.add(fr-1)').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DeadlineExceededError);
    expect((err as DeadlineExceededError).operation).toBe('queue.add(fr-1)');
    expect((err as DeadlineExceededError).timeoutMs).toBe(20);
  });

  it('absorbs a rejection that lands after the deadline (no unhandled rejection)', async () => {
    let rejectLate: (e: Error) => void = () => {};
    const late = new Promise<never>((_, reject) => {
      rejectLate = reject;
    });

    await expect(withDeadline(late, 10, 'op')).rejects.toBeInstanceOf(DeadlineExceededError);
    rejectLate(new Error('ECONNREFUSED'));
    // An unhandled rejection here would reach process-guards.ts and exit(1).
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});
