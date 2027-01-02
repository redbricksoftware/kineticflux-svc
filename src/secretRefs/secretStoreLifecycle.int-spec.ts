import { randomBytes, randomUUID } from 'node:crypto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { databaseOfItsOwn } from '../../test/helpers/databaseOfItsOwn.js';
import { deleteSeededOrg, seedOrgAndFlow } from '../../test/helpers/seedFixtures.js';
import { masterKeyOfTests, startControl, startVaultPod, type VaultPod } from '../../test/helpers/vaultPod.js';
import { withNewToken } from '../../test/helpers/vaultToken.js';
import { MasterKey } from './builtin/masterKey.js';
import { deleteOld, type Move, moveSecrets } from './maintenance/moveSecrets.js';
import { rotateMasterKey } from './maintenance/rotateMasterKey.js';
import type { SecretStoreKind } from './secretStore.config.js';
import { SecretStoreSession, type StoreInUse, whileNoSvcRuns, whileNothingMoves } from './services/secretStoreSession.js';

const TOKEN = 'store-lifecycle-org-token-0123456789-abcdef';
const KINDS: SecretStoreKind[] = ['vault', 'builtin'];
const other = (kind: SecretStoreKind): SecretStoreKind => (kind === 'vault' ? 'builtin' : 'vault');

/** Which store has the secrets, and how that changes. On a database of its own, because it is about all of it. */
describe('the secret store of an installation', () => {
  let database: { drop: () => Promise<void> };
  let ds: DataSource;
  let pods: Record<SecretStoreKind, VaultPod>;
  const masterKeyId = masterKeyOfTests().id;
  const inUse = (kind: SecretStoreKind, id = masterKeyId): StoreInUse => (kind === 'vault' ? { kind } : { kind, masterKeyId: id });

  beforeAll(async () => {
    database = await databaseOfItsOwn('store');
    ds = await startControl();
    pods = { vault: await startVaultPod({ store: 'vault' }), builtin: await startVaultPod({ store: 'builtin' }) };
  });
  afterEach(async () => {
    for (const pod of Object.values(pods)) pod.setHook(undefined);
    for (const { organizationId } of await ds.query<Array<{ organizationId: string }>>(`SELECT "organizationId" FROM "organizations"`)) {
      for (const table of ['secret_access_logs', 'org_vault_recovery_shares', 'organization_vaults']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
      await deleteSeededOrg(ds, organizationId);
    }
    for (const table of ['secret_value_purges', 'connector_oauth_apps', 'assist_platform_configs', 'secret_store_paths', 'secret_store_keys', 'secret_store_data_keys', 'secret_store_leftovers', 'secret_store', 'secret_access_logs'])
      await ds.query(`DELETE FROM "${table}"`);
  });
  afterAll(async () => {
    await Promise.all(Object.values(pods).map((pod) => pod.close()));
    await ds.destroy();
    await database.drop();
  });

  const state = async () => (await ds.query<Array<{ store: string; masterKeyId: string | null }>>(`SELECT "store", "masterKeyId" FROM "secret_store"`))[0];
  const startedWith = async (wanted: StoreInUse) => {
    const session = await new SecretStoreSession(wanted).open();
    await session.onApplicationShutdown();
  };
  async function plainSecret(kind: SecretStoreKind) {
    const f = await seedOrgAndFlow(ds);
    const orgId = f.org.organizationId;
    const value = `plain-${randomUUID()}`;
    const { secretRefId } = await pods[kind].secrets.create(orgId, { name: 'a secret', kind: SecretKindENUM.API_KEY, value }, f.seedUserId);
    return { orgId, userId: f.seedUserId, secretRefId, value };
  }

  describe('at the start of svc', () => {
    it.each(KINDS)('the first start decides, and the same one goes on: %s', async (kind) => {
      await startedWith(inUse(kind));
      expect(await state()).toEqual({ store: kind, masterKeyId: kind === 'builtin' ? masterKeyId : null });
      await plainSecret(kind);
      await startedWith(inUse(kind));
    });

    it.each(KINDS)('secrets in %s: the other store is refused, and nothing changes', async (kind) => {
      await startedWith(inUse(kind));
      await plainSecret(kind);
      const before = await state();
      await expect(startedWith(inUse(other(kind)))).rejects.toThrow(`Set SECRET_STORE=${kind}, or move them first`);
      expect(await state()).toEqual(before);
    });

    it('another master key is refused, and both are named', async () => {
      await startedWith(inUse('builtin'));
      await plainSecret('builtin');
      await expect(startedWith(inUse('builtin', 'aaaaaaaaaaaaaaaa'))).rejects.toThrow(new RegExp(`aaaaaaaaaaaaaaaa.*${masterKeyId}`));
      expect(await state()).toEqual({ store: 'builtin', masterKeyId });
    });

    it('without a single secret, both settings may still change', async () => {
      await startedWith(inUse('vault'));
      await startedWith(inUse('builtin', 'aaaaaaaaaaaaaaaa'));
      await startedWith(inUse('builtin'));
      expect(await state()).toEqual({ store: 'builtin', masterKeyId });
      // But not under an svc that runs.
      const running = await new SecretStoreSession(inUse('builtin')).open();
      await expect(startedWith(inUse('vault'))).rejects.toThrow('SECRET_STORE is "vault"');
      await running.onApplicationShutdown();
    });

    it('several start at once', async () => {
      const sessions = await Promise.all(Array.from({ length: 6 }, () => new SecretStoreSession(inUse('builtin')).open()));
      await expect(whileNoSvcRuns(() => Promise.resolve())).rejects.toThrow('svc is running');
      await Promise.all(sessions.map((session) => session.onApplicationShutdown()));
      await whileNoSvcRuns(() => Promise.resolve());
    });

    it('is refused while the secrets are moved', async () => {
      await whileNoSvcRuns(() => expect(startedWith(inUse('vault'))).rejects.toThrow('being moved'));
    });

    it('a lost connection is made again, and svc stops when the secrets were moved meanwhile', async () => {
      const stop = jest.fn();
      const session = await new SecretStoreSession(inUse('builtin'), stop).open();
      await plainSecret('builtin');
      const pid = async () =>
        (await ds.query<Array<{ pid: number }>>(`SELECT l."pid" FROM pg_locks l JOIN pg_stat_activity a USING ("pid") WHERE l."locktype" = 'advisory' AND a."application_name" = 'kf-secret-store' AND a."datname" = current_database()`))[0]?.pid;
      const until = async (done: () => boolean | Promise<boolean>) => {
        for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 25));
        expect(await done()).toBe(true);
      };
      const first = await pid();
      await ds.query('SELECT pg_terminate_backend($1)', [first]);
      await until(async () => ![undefined, first].includes(await pid()));
      expect(stop).not.toHaveBeenCalled();
      await ds.query(`UPDATE "secret_store" SET "store" = 'vault'`);
      await ds.query('SELECT pg_terminate_backend($1)', [await pid()]);
      await until(() => stop.mock.calls.length === 1);
      await session.onApplicationShutdown();
    });
  });

  describe('a new master key', () => {
    const next = () => new MasterKey(Buffer.alloc(32, 'another key of the tests, 32 by'));
    const rotate = (from: MasterKey, to: MasterKey) => whileNoSvcRuns((client) => rotateMasterKey(client, () => from, to));

    it('opens everything, and the old one nothing', async () => {
      await startedWith(inUse('builtin'));
      const secrets = [await plainSecret('builtin'), await plainSecret('builtin')];
      expect(await rotate(masterKeyOfTests(), next())).toBe(2);
      expect(await state()).toEqual({ store: 'builtin', masterKeyId: next().id });
      await expect(startedWith(inUse('builtin'))).rejects.toThrow('not the one');
      pods.builtin.forget();
      for (const { orgId, secretRefId } of secrets) await expect(pods.builtin.secrets.resolve(orgId, secretRefId)).rejects.toThrow('under another key');
      // Once more is right, also when the old file has been replaced already.
      expect(await rotate(next(), next())).toBeNull();
      expect(await rotate(next(), masterKeyOfTests())).toBe(2);
      for (const { orgId, secretRefId, value } of secrets) expect(await pods.builtin.secrets.resolve(orgId, secretRefId)).toBe(value);
    });

    it('a wrong present key changes nothing', async () => {
      await startedWith(inUse('builtin'));
      await plainSecret('builtin');
      await expect(rotate(new MasterKey(randomBytes(32)), next())).rejects.toThrow('Nothing was changed');
      expect(await state()).toEqual({ store: 'builtin', masterKeyId });
    });

    it('interrupted after any statement, all keys are still under one of the two', async () => {
      await startedWith(inUse('builtin'));
      const secrets = [await plainSecret('builtin'), await plainSecret('builtin'), await plainSecret('builtin')];
      let interrupted = 0;
      for (let stopAt = 1; ; stopAt++) {
        let n = 0;
        const attempt = whileNoSvcRuns((client) => {
          const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
          client.query = (async (...args: unknown[]) => {
            if (++n === stopAt) await ds.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE "application_name" = 'kf-secret-store' AND "datname" = current_database()`);
            return query(...args);
          }) as typeof client.query;
          return rotateMasterKey(client, masterKeyOfTests, next());
        });
        const done = await attempt.then(
          () => true,
          () => false,
        );
        if (done) break;
        interrupted++;
        expect(await ds.query(`SELECT DISTINCT "masterKeyId" FROM "secret_store_data_keys"`)).toEqual([{ masterKeyId }]);
        expect(await state()).toEqual({ store: 'builtin', masterKeyId });
        for (const { orgId, secretRefId, value } of secrets) expect(await pods.builtin.secrets.resolve(orgId, secretRefId)).toBe(value);
      }
      expect(interrupted).toBeGreaterThanOrEqual(7);
      expect((await state()).masterKeyId).toBe(next().id);
    });
  });

  describe('moving to the other store', () => {
    const say = jest.fn();
    const move = (from: SecretStoreKind, more: Partial<Move> = {}) =>
      whileNoSvcRuns((client) => moveSecrets({ client, from: { kind: from, store: pods[from].client }, to: { kind: other(from), store: pods[other(from)].client }, masterKeyId, say, ...more }));
    const clean = (active: SecretStoreKind) => whileNothingMoves((client) => deleteOld(client, pods[active].client, { kind: other(active), store: pods[other(active)].client }));
    const leftovers = async (store: SecretStoreKind) => (await ds.query<Array<{ path: string }>>(`SELECT "path" FROM "secret_store_leftovers" WHERE "store" = $1 ORDER BY "path"`, [store])).map(({ path }) => path);
    /** The vault service reads the replica, and both stores' pods share the database: memory must not help. */
    const forget = () => Object.values(pods).forEach((pod) => pod.forget());

    /** One organization without a vault, one with one that locks itself and one that does not, an OAuth app and the key of Assist. */
    async function installation(kind: SecretStoreKind) {
      await startedWith(inUse(kind));
      const pod = pods[kind];
      const plain = await plainSecret(kind);
      const vaults: Array<{ orgId: string; userId: string; autoUnseal: boolean; values: Map<string, string> }> = [];
      for (const autoUnseal of [true, false]) {
        const f = await seedOrgAndFlow(ds);
        const orgId = f.org.organizationId;
        await withNewToken(pod.vault, TOKEN).initialize(orgId, {}, f.seedUserId);
        // With keys that were changed before, so that the other store has to catch up.
        await pod.vault.rotate(orgId, { currentToken: TOKEN }, f.seedUserId).then(({ generatedToken }) => withNewToken(pod.vault, TOKEN).rotate(orgId, { currentToken: generatedToken! }, f.seedUserId));
        if (!autoUnseal) await ds.query(`UPDATE "organization_vaults" SET "autoUnsealEnabled" = false, "sealedKDerived" = NULL, "sealedKekVersion" = NULL WHERE "organizationId" = $1`, [orgId]);
        const values = new Map<string, string>();
        for (let i = 0; i < 3; i++) {
          const value = `value-${i}-${randomUUID()}`;
          values.set((await pod.secrets.create(orgId, { name: `s${i}`, kind: SecretKindENUM.API_KEY, value }, f.seedUserId)).secretRefId, value);
        }
        vaults.push({ orgId, userId: f.seedUserId, autoUnseal, values });
      }
      // Replaced, so there is an old value that waits for its purge.
      const [replaced] = vaults[0].values.keys();
      await pod.secrets.update(vaults[0].orgId, replaced, { value: 'replaced' }, vaults[0].userId);
      vaults[0].values.set(replaced, 'replaced');
      const appPath = `connector-apps/test-${randomUUID()}`;
      await pod.client.kvWriteVersion(appPath, 'an older one');
      await pod.client.kvWriteVersion(appPath, '{"clientSecret":"app"}');
      await ds.query(`INSERT INTO "connector_oauth_apps" ("vendor", "credentialsVaultPath") VALUES ($1, $2)`, [appPath.slice('connector-apps/'.length), appPath]);
      const versions = await ds.query<unknown[]>(`SELECT "secretRefId", "valueVersion", "kekVersion" FROM "secret_refs" ORDER BY 1`);

      const check = async (active: SecretStoreKind) => {
        const now = pods[active];
        forget();
        expect(await now.secrets.resolve(plain.orgId, plain.secretRefId)).toBe(plain.value);
        expect((await now.client.kvReadVersion(appPath)).value).toBe('{"clientSecret":"app"}');
        for (const { orgId, userId, autoUnseal, values } of vaults) {
          if (!autoUnseal) {
            const [id] = values.keys();
            await expect(now.secrets.resolve(orgId, id)).rejects.toMatchObject({ status: 409 });
            expect(await now.vault.verifyToken(orgId, { orgToken: TOKEN }, userId)).toEqual({ valid: true });
          }
          for (const [id, value] of values) expect(await now.secrets.resolve(orgId, id)).toBe(value);
        }
        expect(await ds.query(`SELECT "secretRefId", "valueVersion", "kekVersion" FROM "secret_refs" ORDER BY 1`)).toEqual(versions);
      };
      return { plain, vaults, appPath, check };
    }

    it.each(KINDS)(
      'from %s and back: everything reads as before, with and without the token',
      async (kind) => {
        const { check, vaults } = await installation(kind);
        await check(kind);
        expect(await move(kind)).toBe(8);
        expect((await state()).store).toBe(other(kind));
        await check(other(kind));

        // And it goes on: a new value, a changed token, and the old ones are purged.
        const pod = pods[other(kind)];
        const [vault] = vaults;
        const [id] = vault.values.keys();
        forget();
        const { generatedToken } = await pod.vault.rotate(vault.orgId, { currentToken: TOKEN }, vault.userId);
        await withNewToken(pod.vault, TOKEN).rotate(vault.orgId, { currentToken: generatedToken! }, vault.userId);
        await pod.secrets.update(vault.orgId, id, { value: 'newer' }, vault.userId);
        expect(await pod.secrets.resolve(vault.orgId, id)).toBe('newer');
        await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour'`);
        await pod.sweeper.sweep();
        expect(await ds.query('SELECT 1 FROM "secret_value_purges"')).toEqual([]);

        expect(await move(other(kind))).toBe(8);
        forget();
        expect(await pods[kind].secrets.resolve(vault.orgId, id)).toBe('newer');
      },
      60_000,
    );

    it.each(KINDS)('from %s: the old values are deleted only by the second command', async (kind) => {
      const { check, appPath } = await installation(kind);
      const paths = (await ds.query<Array<{ path: string }>>(`SELECT "vaultPath" AS "path" FROM "secret_refs" UNION SELECT "vaultPath" FROM "secret_value_purges"`)).map(({ path }) => path).concat(appPath);
      await move(kind);
      expect(await leftovers(kind)).toEqual([...paths].sort());
      const old = pods[kind].client;
      for (const path of paths) expect((await old.kvReadVersion(path)).value).toBeTruthy();
      expect(await clean(other(kind))).toBe(paths.length);
      for (const path of paths) await expect(old.kvReadVersion(path)).rejects.toThrow(NotFoundException);
      expect(await leftovers(kind)).toEqual([]);
      await check(other(kind));
      expect(await clean(other(kind))).toBe(0);
    });

    it('deletes nothing while the new store lacks a value', async () => {
      const { plain } = await installation('vault');
      await move('vault');
      const [{ vaultPath }] = await ds.query<Array<{ vaultPath: string }>>(`SELECT "vaultPath" FROM "secret_refs" WHERE "secretRefId" = $1`, [plain.secretRefId]);
      await ds.query(`DELETE FROM "secret_store_paths" WHERE "path" = $1`, [vaultPath]);
      await expect(clean('builtin')).rejects.toThrow(`only the old store has these: secret ${plain.secretRefId}`);
      expect((await pods.vault.client.kvReadVersion(vaultPath)).value).toBe(plain.value);
    });

    it.each(KINDS)(
      'from %s: stopped at any point, the old store still works, and a repetition ends it',
      async (kind) => {
        const { check } = await installation(kind);
        let attempts = 0;
        // Every few effects on either store: all of them would take minutes.
        for (let stopAt = 1; ; stopAt += 7) {
          let n = 0;
          for (const pod of Object.values(pods)) {
            pod.setHook((effect, when) => {
              if (effect.kind === 'vault' && ++n >= stopAt) throw new Error(`stopped ${when} ${effect.what}`);
            });
          }
          const done = await move(kind).then(
            () => true,
            (err: Error) => (expect(err.message).toContain('stopped'), false),
          );
          for (const pod of Object.values(pods)) pod.setHook(undefined);
          if (done) {
            expect(n).toBeGreaterThan(50);
            break;
          }
          attempts++;
          expect((await state()).store).toBe(kind);
          if (attempts % 5 === 1) await check(kind);
        }
        expect(attempts).toBeGreaterThan(8);
        await check(other(kind));
        expect(await leftovers(other(kind))).toEqual([]);
      },
      120_000,
    );

    it('an interrupted move leaves no copy of a secret that is deleted before the next one', async () => {
      const { plain } = await installation('builtin');
      const [{ vaultPath }] = await ds.query<Array<{ vaultPath: string }>>(`SELECT "vaultPath" FROM "secret_refs" WHERE "secretRefId" = $1`, [plain.secretRefId]);
      pods.vault.setHook(({ what }) => {
        if (what === 'transitEncrypt') throw new Error('stopped');
      });
      await expect(move('builtin')).rejects.toThrow('stopped');
      pods.vault.setHook(undefined);
      expect(await pods.vault.client.kvCurrentVersion(vaultPath)).toBe(1);
      await ds.query(`DELETE FROM "secret_refs" WHERE "secretRefId" = $1`, [plain.secretRefId]);
      await move('builtin');
      expect(await pods.vault.client.kvCurrentVersion(vaultPath)).toBe(0);
    });

    it('names what cannot be read, and leaves it only when told to', async () => {
      const { plain, vaults } = await installation('vault');
      const [{ vaultPath }] = await ds.query<Array<{ vaultPath: string }>>(`SELECT "vaultPath" FROM "secret_refs" WHERE "secretRefId" = $1`, [plain.secretRefId]);
      await pods.vault.client.kvDestroyVersions(vaultPath, [1]);
      await expect(move('vault')).rejects.toThrow(new RegExp(`secret ${plain.secretRefId}.*Nothing was changed`));
      expect((await state()).store).toBe('vault');
      expect(await move('vault', { leaveUnreadable: true })).toBe(8);
      const [id, value] = [...vaults[0].values][0];
      forget();
      expect(await pods.builtin.secrets.resolve(vaults[0].orgId, id)).toBe(value);
    });

    it('a store that is not there counts nothing as lost', async () => {
      await installation('vault');
      const { VaultUnavailableException } = await import('./services/secretStore.js');
      pods.vault.setHook(() => {
        throw new VaultUnavailableException('Vault is down', 0);
      });
      await expect(move('vault', { leaveUnreadable: true })).rejects.toThrow('Vault is down');
      expect((await state()).store).toBe('vault');
    });

    it('a move to where they are is refused', async () => {
      await startedWith(inUse('builtin'));
      await expect(move('vault')).rejects.toThrow('"builtin" already');
    });

    it('the audit log has one line for it', async () => {
      await installation('vault');
      await ds.query(`DELETE FROM "secret_access_logs"`);
      await move('vault');
      await clean('builtin');
      expect(await ds.query(`SELECT "actorId", "action", "succeeded" FROM "secret_access_logs" ORDER BY "createdAt"`)).toEqual([
        { actorId: 'secret-store-command', action: 'WRITE', succeeded: true },
        { actorId: 'secret-store-command', action: 'DELETE', succeeded: true },
      ]);
    });
  });
});
