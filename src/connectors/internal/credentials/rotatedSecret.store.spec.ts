import type { Redis } from 'ioredis';
import type { SecretRefService } from '../../../secretRefs/services/secretRef.service.js';
import { RotatedSecretStore } from './rotatedSecret.store.js';

const OLD = JSON.stringify({ accessToken: 'access-0', refreshToken: 'refresh-0' });
const NEW = JSON.stringify({ accessToken: 'access-1', refreshToken: 'refresh-1' });

function build(update: jest.Mock) {
  const kept = new Map<string, string>();
  const redis = {
    set: jest.fn((key: string, value: string, _ex: 'EX', _ttl: number, nx?: 'NX') => Promise.resolve(nx && kept.has(key) ? null : kept.set(key, value) && 'OK')),
    get: jest.fn((key: string) => Promise.resolve(kept.get(key) ?? null)),
    del: jest.fn((key: string) => Promise.resolve(Number(kept.delete(key)))),
  };
  return { store: new RotatedSecretStore(redis as unknown as Redis, { update } as unknown as SecretRefService), redis, kept };
}

/** svc-032-02 / svc-038-03: a refresh token that the vendor has replaced must survive a failed write. */
describe('RotatedSecretStore', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  async function save(store: RotatedSecretStore, stillLeased = () => Promise.resolve(true)): Promise<unknown> {
    const saving = store.save('org', 'ref', OLD, NEW, 'system', stillLeased).catch((err: unknown) => err);
    await jest.runAllTimersAsync();
    return saving;
  }

  it('writes to the vault and keeps nothing behind', async () => {
    const update = jest.fn().mockResolvedValue({});
    const { store, kept } = build(update);
    await save(store);
    expect(update.mock.calls).toEqual([['org', 'ref', { value: NEW }, 'system']]);
    expect(kept.size).toBe(0);
    await expect(store.latest('org', 'ref', NEW, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: NEW });
  });

  it('tries a failed write again', async () => {
    const update = jest.fn().mockRejectedValueOnce(new Error('vault down')).mockResolvedValue({});
    const { store, kept } = build(update);
    await expect(save(store)).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledTimes(2);
    expect(kept.size).toBe(0);
  });

  it('keeps the new value while the vault is down, unreadable without the old one, and stores it at the next use', async () => {
    const update = jest.fn().mockRejectedValue(new Error('vault down'));
    const { store, kept } = build(update);
    await expect(save(store)).resolves.toBeUndefined();
    expect([...kept.values()].join()).not.toMatch(/access-1|refresh-1/);

    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: OLD });
    expect(kept.size).toBe(1);

    update.mockReset().mockResolvedValue({});
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: NEW });
    expect(update.mock.calls).toEqual([['org', 'ref', { value: NEW }, expect.any(String)]]);
    expect(kept.size).toBe(0);
  });

  it('has the new value before the write starts, so a server that dies during it loses nothing', async () => {
    const update = jest
      .fn()
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockResolvedValue({});
    const { store } = build(update);
    void store.save('org', 'ref', OLD, NEW, 'system', () => Promise.resolve(true));
    await jest.advanceTimersByTimeAsync(0);
    expect(update).toHaveBeenCalledTimes(1);
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: NEW });
  });

  it('svc-915-02: does not write to the vault once another server has the lease', async () => {
    const update = jest.fn().mockResolvedValue({});
    const { store } = build(update);
    await expect(save(store, () => Promise.resolve(false))).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    // Kept, in case the other server did not renew.
    await expect(store.newest('ref', OLD)).resolves.toBe(NEW);
  });

  it('svc-915-02: asks again before each attempt', async () => {
    const update = jest.fn().mockRejectedValue(new Error('vault down'));
    const { store } = build(update);
    const stillLeased = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    await save(store, stillLeased);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('svc-915-02: does not replace a value that another server kept', async () => {
    const { store, kept } = build(jest.fn().mockRejectedValue(new Error('vault down')));
    await save(store);
    const before = [...kept.values()];
    await save(store, () => Promise.resolve(false));
    expect([...kept.values()]).toEqual(before);
  });

  it('ignores a kept value when the stored one was changed since', async () => {
    const { store } = build(jest.fn().mockRejectedValue(new Error('vault down')));
    await save(store);
    await expect(store.latest('org', 'ref', 'changed by hand', () => Promise.resolve(true))).resolves.toEqual({ value: 'changed by hand', stored: 'changed by hand' });
  });

  it('reports the failure when Redis is down too, and reads the vault value', async () => {
    const { store, redis } = build(jest.fn().mockRejectedValue(new Error('vault down')));
    redis.set.mockRejectedValue(new Error('redis down'));
    redis.get.mockRejectedValue(new Error('redis down'));
    await expect(save(store)).resolves.toMatchObject({ message: 'vault down' });
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: OLD, stored: OLD });
  });
});
