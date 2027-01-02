import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type { DataSource } from 'typeorm';
import { SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { startControl } from '../../../test/helpers/vaultPod.js';
import { createBuiltinStore } from '../createSecretStore.js';
import { type SecretAccessLogEntry, VaultUnavailableException } from '../services/secretStore.js';
import { type BuiltinSecretStore, UnreadableValueError } from './builtinSecretStore.js';
import { MasterKey } from './masterKey.js';

/** What only the built-in store has to do itself. The rest is in secretStore.contract.int-spec.ts. */
describe('the built-in secret store and a database that was changed', () => {
  const keyBytes = randomBytes(32);
  const keyText = keyBytes.toString('base64');
  let store: BuiltinSecretStore;
  let ds: DataSource;
  const log: SecretAccessLogEntry[] = [];
  const ctx = { organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: 'test', source: SecretAccessSourceENUM.SVC };
  const open = (key = Buffer.from(keyBytes)) => createBuiltinStore(new MasterKey(key), (entry) => void log.push(entry));
  const pathOf = (orgId: string) => `orgs/${orgId}/${randomUUID()}`;

  beforeAll(async () => {
    store = await open();
    ds = await startControl();
  });
  afterAll(async () => {
    await store.onApplicationShutdown();
    await ds.destroy();
  });

  /** It read before, and is refused now: not as missing, and without saying what it was. */
  async function expectUnreadable(path: string, value: string, change: () => Promise<unknown>) {
    expect(await store.read(path, ctx)).toBe(value);
    await change();
    log.length = 0;
    const err = await store.read(path, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnreadableValueError);
    expect((err as UnreadableValueError).getStatus()).toBe(500);
    expect(log).toMatchObject([{ succeeded: false }]);
    for (const text of [inspect(err, { depth: 9 }), JSON.stringify(log)]) for (const secret of [value, keyText]) expect(text).not.toContain(secret);
    await expect(store.kvReadVersion(path)).rejects.toBeInstanceOf(UnreadableValueError);
    await expect(store.readWithVersion(path, ctx)).rejects.toBeInstanceOf(UnreadableValueError);
  }

  it.each([
    ['the format', 0],
    ['the nonce', 1],
    ['the value', 14],
    ['the tag', -1],
  ])('a changed byte is found: %s', async (_name, at) => {
    const path = pathOf(randomUUID());
    await store.write(path, 'the-value', ctx);
    await expectUnreadable(path, 'the-value', () => ds.query(`UPDATE "secret_store_values" SET "sealed" = set_byte("sealed", $2, get_byte("sealed", $2) # 255) WHERE "path" = $1`, [path, at < 0 ? 1 + 12 + 9 + 16 + at : at]));
  });

  it.each([0, 1, 28])('a value cut to %s bytes is found', async (length) => {
    const path = pathOf(randomUUID());
    await store.write(path, 'the-value', ctx);
    await expectUnreadable(path, 'the-value', () => ds.query(`UPDATE "secret_store_values" SET "sealed" = substr("sealed", 1, $2) WHERE "path" = $1`, [path, length]));
  });

  it('the value of another name, of another version and of another organization is found', async () => {
    const orgId = randomUUID();
    const [mine, sibling, foreign] = [pathOf(orgId), pathOf(orgId), pathOf(randomUUID())];
    const put = (from: string, version: number) =>
      ds.query(`UPDATE "secret_store_values" t SET "sealed" = s."sealed", "dataKeyId" = s."dataKeyId" FROM "secret_store_values" s WHERE t."path" = $1 AND t."version" = 2 AND s."path" = $2 AND s."version" = $3`, [mine, from, version]);
    for (const [from, version] of [
      [sibling, 2],
      [mine, 1],
      [foreign, 2],
    ] as const) {
      for (const path of [mine, sibling, foreign]) {
        await store.kvDeleteMetadata(path, ctx);
        await store.write(path, 'an old one', ctx);
        await store.write(path, `value of ${path}`, ctx);
      }
      await expectUnreadable(mine, `value of ${mine}`, () => put(from, version));
    }
  });

  it('the data key of another organization is found', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const path = pathOf(a);
    await store.write(path, 'the-value', ctx);
    await store.write(pathOf(b), 'another', ctx);
    await expectUnreadable(path, 'the-value', () => ds.query(`UPDATE "secret_store_data_keys" t SET "wrappedKey" = s."wrappedKey" FROM "secret_store_data_keys" s WHERE t."organizationId" = $1 AND s."organizationId" = $2`, [a, b]));
  });

  it('a key in the place of another is found', async () => {
    const [a, b] = [`org-kek-${randomUUID()}`, `org-kek-${randomUUID()}`];
    for (const name of [a, b]) await store.transitCreateKey(name);
    const sealed = await store.transitEncrypt(a, Buffer.from('k'));
    await ds.query(`UPDATE "secret_store_key_versions" t SET "sealed" = s."sealed", "dataKeyId" = s."dataKeyId" FROM "secret_store_key_versions" s WHERE t."name" = $1 AND s."name" = $2`, [a, b]);
    await expect(store.transitDecrypt(a, sealed)).rejects.toBeInstanceOf(UnreadableValueError);
    await expect(store.transitEncrypt(a, Buffer.from('k'))).rejects.toBeInstanceOf(UnreadableValueError);
  });

  it('another master key opens nothing', async () => {
    const path = pathOf(randomUUID());
    await store.write(path, 'the-value', ctx);
    const other = await open(randomBytes(32));
    try {
      await expect(other.read(path, ctx)).rejects.toBeInstanceOf(UnreadableValueError);
    } finally {
      await other.onApplicationShutdown();
    }
  });

  it('the same value is never stored the same way twice, and never as text', async () => {
    const path = pathOf(randomUUID());
    for (let i = 0; i < 5; i++) await store.write(path, 'the-value-in-clear', ctx);
    const rows = await ds.query<Array<{ sealed: Buffer }>>(`SELECT "sealed" FROM "secret_store_values" WHERE "path" = $1`, [path]);
    expect(new Set(rows.map(({ sealed }) => sealed.subarray(1, 13).toString('hex'))).size).toBe(5);
    for (const { sealed } of rows) expect(sealed.includes('the-value-in-clear')).toBe(false);
  });

  it('a destroyed value and a retired key are gone from the table', async () => {
    const path = pathOf(randomUUID());
    await store.write(path, 'v', ctx);
    await store.destroyVersions(path, [1], ctx);
    expect(await ds.query(`SELECT "sealed" FROM "secret_store_values" WHERE "path" = $1`, [path])).toEqual([{ sealed: null }]);
    const key = `org-kek-${randomUUID()}`;
    await store.transitCreateKey(key);
    await store.transitRotateKey(key);
    await store.transitConfigKey(key, { minDecryptionVersion: 2 });
    await store.transitConfigKey(key, { minDecryptionVersion: 1 });
    expect(await store.transitReadMinDecryptionVersion(key)).toBe(2);
    expect(await ds.query(`SELECT "version" FROM "secret_store_key_versions" WHERE "name" = $1`, [key])).toEqual([{ version: 2 }]);
  });

  it('many first secrets of one organization at once get one data key', async () => {
    const orgId = randomUUID();
    const paths = Array.from({ length: 40 }, () => pathOf(orgId));
    await Promise.all(paths.map((path) => store.write(path, path, ctx)));
    for (const path of paths) expect(await store.read(path, ctx)).toBe(path);
    expect(await ds.query(`SELECT count(*)::int AS "n" FROM "secret_store_data_keys" WHERE "organizationId" = $1`, [orgId])).toEqual([{ n: 1 }]);
  });

  it('more callers than connections, each in a transaction of the application', async () => {
    await Promise.all(
      Array.from({ length: 30 }, () =>
        ds.transaction(async (em) => {
          await em.query('SELECT 1');
          const path = pathOf(randomUUID());
          await store.write(path, 'v', ctx);
          expect(await store.read(path, ctx)).toBe('v');
        }),
      ),
    );
  });

  it('says that it cannot be reached, as Vault does', async () => {
    const lost = await open();
    await lost.onApplicationShutdown();
    const port = process.env.DB_PORT;
    await expect(store.check()).rejects.toThrow();
    process.env.DB_PORT = '9';
    try {
      await expect(open()).rejects.toThrow();
    } finally {
      process.env.DB_PORT = port;
    }
    const broken = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
    const inner = (store as unknown as { deps: { dataSource: DataSource } }).deps.dataSource;
    const query = jest.spyOn(inner, 'query').mockRejectedValue(broken);
    await expect(store.read(pathOf(randomUUID()), ctx)).rejects.toBeInstanceOf(VaultUnavailableException);
    query.mockRestore();
  });

  it('shows no key when it is logged', () => {
    const key = new MasterKey(Buffer.from(keyBytes));
    const text = inspect(key, { depth: 9, showHidden: true }) + JSON.stringify(key);
    for (const secret of [keyText, keyBytes.toString('hex')]) expect(text).not.toContain(secret);
  });
});
