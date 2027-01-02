import { randomBytes, randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { masterKeyOfTests } from '../../../test/helpers/vaultPod.js';
import { createBuiltinStore } from '../createSecretStore.js';
import { BuiltinSecretStore } from '../builtin/builtinSecretStore.js';
import { type AccessContext, type SecretAccessLogEntry, type SecretStore, VALUE_MISSING_MESSAGE, VaultOperationError } from './secretStore.js';
import { VaultClient } from './vault.client.js';
import { StaticTokenProvider } from './vaultTokenProvider.js';

/** What svc relies on, the same for both stores. On a real Vault and a real Postgres. */
const STORES: Record<string, (recordAccess: (entry: SecretAccessLogEntry) => void) => SecretStore | Promise<SecretStore>> = {
  vault: (recordAccess) => new VaultClient({ baseUrl: process.env.VAULT_ADDR!, tokenProvider: new StaticTokenProvider(process.env.VAULT_TOKEN!), recordAccess }),
  builtin: (recordAccess) => createBuiltinStore(masterKeyOfTests(), recordAccess),
};

describe.each(Object.keys(STORES))('the secret store: %s', (kind) => {
  let store: SecretStore;
  const log: SecretAccessLogEntry[] = [];
  const orgId = randomUUID();
  const ctx: AccessContext = { organizationId: null, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: 'test', source: SecretAccessSourceENUM.SVC };
  const freshPath = () => `orgs/${orgId}/${randomUUID()}`;
  const freshKey = async () => {
    const name = `org-kek-${randomUUID()}`;
    await store.transitCreateKey(name);
    return name;
  };
  const childToken = async () => (await store.tokenCreate({ policies: ['root'], metadata: { org_id: orgId }, ttlSeconds: 60 })).clientToken;
  const decrypt = async (key: string, sealed: string) => store.transitDecrypt(key, sealed, { childToken: await childToken() });

  beforeAll(async () => {
    store = await STORES[kind]((entry) => void log.push(entry));
  });
  beforeEach(() => void (log.length = 0));
  afterAll(async () => {
    if (store instanceof BuiltinSecretStore) await store.onApplicationShutdown();
  });

  describe('values', () => {
    it.each([
      ['text', 'a value'],
      ['empty', ''],
      ['quotes, lines and zero bytes', `"'\\\n\r\t\u0000 %s $1`],
      ['other scripts', 'Zażółć 秘密 🔑'],
      ['large', 'x'.repeat(700_000)],
    ])('comes back as it was written: %s', async (_name, value) => {
      const path = freshPath();
      await store.write(path, value, ctx);
      expect(await store.read(path, ctx)).toBe(value);
      expect(await store.kvReadVersion(path)).toEqual({ value, version: 1 });
    });

    it.each(['connector-apps/acme', 'assist/platform/00000000-0000-4000-8000-000000000001', 'orgs/not-a-uuid/with space/ü%2F'])('the path %s', async (prefix) => {
      const path = `${prefix}-${randomUUID()}`;
      await store.write(path, 'v', ctx);
      expect(await store.read(path, ctx)).toBe('v');
      await store.kvDeleteMetadata(path, ctx);
      await expect(store.read(path, ctx)).rejects.toMatchObject({ vaultStatus: 404 });
    });

    it('has versions', async () => {
      const path = freshPath();
      expect(await store.kvCurrentVersion(path)).toBe(0);
      expect(await store.kvWriteVersion(path, 'one')).toEqual({ version: 1 });
      expect(await store.kvWriteVersion(path, 'two')).toEqual({ version: 2 });
      expect(await store.kvReadVersion(path, 1)).toEqual({ value: 'one', version: 1 });
      expect(await store.kvCurrentVersion(path)).toBe(2);
      await store.kvRollback(path, 1);
      expect(await store.kvReadVersion(path)).toEqual({ value: 'one', version: 3 });
    });

    it('keeps the last ten', async () => {
      const path = freshPath();
      for (let i = 1; i <= 12; i++) await store.kvWriteVersion(path, `v${i}`);
      await expect(store.kvReadVersion(path, 2)).rejects.toThrow(NotFoundException);
      expect(await store.kvReadVersion(path, 3)).toEqual({ value: 'v3', version: 3 });
      expect(await store.kvCurrentVersion(path)).toBe(12);
    });

    it('destroys versions and keeps the others', async () => {
      const path = freshPath();
      for (const value of ['one', 'two', 'three']) await store.kvWriteVersion(path, value);
      await store.kvDestroyVersions(path, [1]);
      await store.destroyVersions(path, [2, 99], ctx);
      await expect(store.kvReadVersion(path, 1)).rejects.toThrow(VALUE_MISSING_MESSAGE);
      await expect(store.kvReadVersion(path, 2)).rejects.toThrow(VALUE_MISSING_MESSAGE);
      expect(await store.read(path, ctx)).toBe('three');
      await store.destroyVersions(path, [3], ctx);
      expect(await store.readWithVersion(path, ctx)).toMatchObject({ value: null, version: 3 });
      expect(await store.writeAtVersion(path, 'four', 3, ctx)).toBe(4);
    });

    it('hides a deleted value, counts on after it, and removes a path for ever', async () => {
      const path = freshPath();
      await store.write(path, 'v', ctx);
      await store.delete(path, ctx);
      await expect(store.read(path, ctx)).rejects.toBeInstanceOf(VaultOperationError);
      expect(await store.readWithVersion(path, ctx)).toMatchObject({ value: null, version: 1 });
      await store.write(path, 'w', ctx);
      expect(await store.readWithVersion(path, ctx)).toMatchObject({ value: 'w', version: 2, writtenAt: expect.any(Date) as Date });
      await store.kvDeleteMetadata(path, ctx);
      expect(await store.kvCurrentVersion(path)).toBe(0);
      expect(await store.readWithVersion(path, ctx)).toEqual({ value: null, version: 0, writtenAt: null });
    });

    it('deleting nothing is right', async () => {
      const path = freshPath();
      await store.delete(path, ctx);
      await store.kvDeleteMetadata(path, ctx);
      await store.kvDestroyVersions(path, [1]);
      expect(await store.kvReadCustomMetadata(path)).toEqual({});
      expect(await store.kvCurrentVersion(path)).toBe(0);
    });

    it('writes at a version only when it is the current one', async () => {
      const path = freshPath();
      expect(await store.writeAtVersion(path, 'too early', 3, ctx)).toBeNull();
      expect(await store.kvCurrentVersion(path)).toBe(0);
      expect(await store.writeAtVersion(path, 'one', 0, ctx)).toBe(1);
      expect(await store.writeAtVersion(path, 'again', 0, ctx)).toBeNull();
      expect(await store.writeAtVersion(path, 'two', 1, ctx)).toBe(2);
      expect(await store.read(path, ctx)).toBe('two');
    });

    it('many at once: each write its own version, and only one of those that want the same', async () => {
      const path = freshPath();
      const written = await Promise.all(Array.from({ length: 8 }, (_, i) => store.kvWriteVersion(path, `v${i}`)));
      expect(written.map(({ version }) => version).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      for (const [i, { version }] of written.entries()) expect((await store.kvReadVersion(path, version)).value).toBe(`v${i}`);
      const won = await Promise.all(Array.from({ length: 20 }, (_, i) => store.writeAtVersion(path, `w${i}`, 8, ctx)));
      expect(won.filter((version) => version !== null)).toEqual([9]);
    });

    it('records each access once, never with the value', async () => {
      const path = freshPath();
      const context = { ...ctx, organizationId: orgId, secretRefId: randomUUID() };
      await store.write(path, 'the-value', context);
      await store.read(path, context);
      await store.kvDeleteMetadata(path, context);
      await expect(store.read(path, context)).rejects.toThrow();
      await store.kvWriteVersion(path, 'the-value');
      await store.kvReadVersion(path);
      expect(log.map(({ action, succeeded }) => [action, succeeded])).toEqual([
        [SecretAccessActionENUM.WRITE, true],
        [SecretAccessActionENUM.READ, true],
        [SecretAccessActionENUM.DELETE, true],
        [SecretAccessActionENUM.READ, false],
      ]);
      expect(log[0]).toMatchObject(context);
      expect(JSON.stringify(log)).not.toContain('the-value');
    });
  });

  describe('keys', () => {
    it('encrypts and decrypts, with every version from the limit on', async () => {
      const key = await freshKey();
      const plaintext = randomBytes(32);
      const first = await store.transitEncrypt(key, plaintext);
      await store.transitRotateKey(key);
      const second = await store.transitEncrypt(key, plaintext);
      expect(second).not.toBe(first);
      expect(await store.transitReadLatestVersion(key)).toBe(2);
      expect(await store.transitReadMinDecryptionVersion(key)).toBe(1);
      expect(await decrypt(key, first)).toEqual(plaintext);
      await store.transitConfigKey(key, { minDecryptionVersion: 2 });
      expect(await store.transitReadMinDecryptionVersion(key)).toBe(2);
      await expect(decrypt(key, first)).rejects.toMatchObject({ vaultStatus: 400 });
      expect(await store.transitDecryptServiceToken(key, second)).toEqual(plaintext);
    });

    it('making a key again changes nothing', async () => {
      const key = await freshKey();
      const sealed = await store.transitEncrypt(key, Buffer.from('k'));
      await Promise.all([store.transitCreateKey(key), store.transitCreateKey(key)]);
      expect(await store.transitReadLatestVersion(key)).toBe(1);
      expect(await decrypt(key, sealed)).toEqual(Buffer.from('k'));
      expect(await store.transitListKeys()).toContain(key);
    });

    it('many at once: a version for each rotation', async () => {
      const key = await freshKey();
      await Promise.all(Array.from({ length: 10 }, () => store.transitRotateKey(key)));
      expect(await store.transitReadLatestVersion(key)).toBe(11);
    });

    it('refuses what another key has made, and what is no ciphertext', async () => {
      const [key, other] = [await freshKey(), await freshKey()];
      const sealed = await store.transitEncrypt(other, Buffer.from('k'));
      await expect(decrypt(key, sealed)).rejects.toThrow();
      await expect(decrypt(key, 'nonsense')).rejects.toMatchObject({ vaultStatus: 400 });
      expect(await decrypt(other, sealed)).toEqual(Buffer.from('k'));
    });

    it('says when there is no such key', async () => {
      const name = `org-kek-${randomUUID()}`;
      await expect(store.transitReadLatestVersion(name)).rejects.toMatchObject({ vaultStatus: 404 });
      await expect(store.transitReadMinDecryptionVersion(name)).rejects.toMatchObject({ vaultStatus: 404 });
      await expect(store.transitConfigKey(name, { minDecryptionVersion: 0 })).rejects.toThrow('positive integer');
    });
  });
});
