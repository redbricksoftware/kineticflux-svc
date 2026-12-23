import type { Redis } from 'ioredis';
import { hkdfSync } from 'node:crypto';
import { aesGcmEncrypt, packAesGcm } from '../../../orgVault/utils/aesGcm.util.js';
import { type SecretRefService, SecretValueSupersededException } from '../../../secretRefs/services/secretRef.service.js';
import { RotatedSecretStore } from './rotatedSecret.store.js';

const OLD = JSON.stringify({ accessToken: 'access-0', refreshToken: 'refresh-0' });
const NEW = JSON.stringify({ accessToken: 'access-1', refreshToken: 'refresh-1' });

function build(update: jest.Mock, resolve = jest.fn().mockResolvedValue(OLD)) {
  const kept = new Map<string, string>();
  const redis = {
    set: jest.fn((key: string, value: string, _ex: 'EX', _ttl: number, nx?: 'NX') => Promise.resolve(nx && kept.has(key) ? null : kept.set(key, value) && 'OK')),
    get: jest.fn((key: string) => Promise.resolve(kept.get(key) ?? null)),
    mget: jest.fn((...keys: string[]) => Promise.resolve(keys.map((key) => kept.get(key) ?? null))),
    del: jest.fn((key: string) => Promise.resolve(Number(kept.delete(key)))),
    // Does what the script says, so that a script without the comparison deletes in any case (svc-944-06). The int-spec has a real Redis.
    eval: jest.fn((script: string, _keys: number, key: string, copy: string) => {
      if (!script.includes("redis.call('DEL', KEYS[1])")) throw new Error(`what does this do: ${script}`);
      const compares = /^if redis\.call\('GET', KEYS\[1\]\) == ARGV\[1\] then/.test(script);
      return Promise.resolve(!compares || kept.get(key) === copy ? Number(kept.delete(key)) : 0);
    }),
  };
  return { store: new RotatedSecretStore(redis as unknown as Redis, { update, resolve } as unknown as SecretRefService), redis, kept };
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
    expect(update.mock.calls).toEqual([['org', 'ref', { value: NEW, replaces: OLD }, 'system']]);
    expect(kept.size).toBe(0);
    await expect(store.latest('org', 'ref', NEW, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: NEW });
  });

  it('leaves the copy that another server has made meanwhile (svc-921-05, svc-934-02)', async () => {
    const { store, kept } = build(
      jest.fn(() => {
        for (const key of kept.keys()) kept.set(key, 'of the other server');
        return Promise.resolve({});
      }),
    );
    await save(store);
    expect([...kept.values()]).toEqual(['of the other server']);
  });

  it('tries a failed write again', async () => {
    const update = jest.fn().mockRejectedValueOnce(new Error('vault down')).mockResolvedValue({});
    const { store, kept } = build(update);
    await expect(save(store)).resolves.toBe(NEW);
    expect(update).toHaveBeenCalledTimes(2);
    expect(kept.size).toBe(0);
  });

  it('keeps the new value while the vault is down, unreadable without the old one, and stores it at the next use', async () => {
    const update = jest.fn().mockRejectedValue(new Error('vault down'));
    const { store, kept } = build(update);
    await expect(save(store)).resolves.toBe(NEW);
    expect([...kept.values()].join()).not.toMatch(/access-1|refresh-1/);

    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: OLD });
    expect(kept.size).toBe(1);

    update.mockReset().mockResolvedValue({});
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: NEW });
    expect(update.mock.calls).toEqual([['org', 'ref', { value: NEW, replaces: OLD }, expect.any(String)]]);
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
    await expect(save(store, () => Promise.resolve(false))).resolves.toBe(NEW);
    expect(update).not.toHaveBeenCalled();
    // Kept, in case the other server did not renew.
    await expect(store.newest('ref', OLD)).resolves.toBe(NEW);
  });

  it('uses what the other server has stored, once that has the lease (svc-915-02, svc-919-02)', async () => {
    const { store } = build(jest.fn(), jest.fn().mockResolvedValue('newer'));
    await expect(save(store, () => Promise.resolve(false))).resolves.toBe('newer');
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

  it('uses the newer value, and does not try again, when another server has renewed the token since (svc-919-02)', async () => {
    const update = jest.fn().mockRejectedValue(new SecretValueSupersededException('ref'));
    const { store } = build(update, jest.fn().mockResolvedValue('newer'));
    await expect(save(store)).resolves.toBe('newer');
    expect(update).toHaveBeenCalledTimes(1);
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: 'newer', stored: 'newer' });
  });

  it.each(['while it writes to the vault', 'before it keeps its own'])('a server that wakes up late, %s, leaves alone the newer token that is only in Redis (svc-921-05)', async (when) => {
    // T3 was made from T2 by another server, while the vault was down again.
    let vault = OLD;
    const T3 = JSON.stringify({ accessToken: 'access-2', refreshToken: 'refresh-2' });
    const other = jest.fn().mockRejectedValue(new Error('vault down'));
    let keepT3: () => Promise<unknown> = () => Promise.resolve();
    const late = build(
      jest.fn(async () => {
        if (when.startsWith('while')) await keepT3();
        vault = NEW;
      }),
    );
    const newer = new RotatedSecretStore(late.redis as unknown as Redis, { update: other, resolve: jest.fn() } as unknown as SecretRefService);
    keepT3 = () => newer.save('org', 'ref', NEW, T3, 'system', () => Promise.resolve(true));
    if (when.startsWith('before')) {
      const keeping = keepT3();
      await jest.runAllTimersAsync();
      await keeping;
    }
    await save(late.store);
    await expect(newer.latest('org', 'ref', vault, () => Promise.resolve(true))).resolves.toEqual({ value: T3, stored: NEW });
  });

  it('finds what a server of an earlier version has kept', async () => {
    const { store, kept } = build(jest.fn().mockResolvedValue({}));
    const key = Buffer.from(hkdfSync('sha256', OLD, 'ref', 'kf-rotated-secret', 32));
    kept.set('kf:connector:rotated-secret:ref', packAesGcm(aesGcmEncrypt(Buffer.from(NEW, 'utf8'), key)));
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: NEW, stored: NEW });
    expect(kept.size).toBe(0);
  });

  it('reports the failure when Redis is down too, and reads the vault value', async () => {
    const { store, redis } = build(jest.fn().mockRejectedValue(new Error('vault down')));
    redis.set.mockRejectedValue(new Error('redis down'));
    redis.get.mockRejectedValue(new Error('redis down'));
    redis.mget.mockRejectedValue(new Error('redis down'));
    await expect(save(store)).resolves.toMatchObject({ message: 'vault down' });
    await expect(store.latest('org', 'ref', OLD, () => Promise.resolve(true))).resolves.toEqual({ value: OLD, stored: OLD });
  });
});
