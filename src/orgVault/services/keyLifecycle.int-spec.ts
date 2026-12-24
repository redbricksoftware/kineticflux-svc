import { randomBytes, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import {
  Connector,
  ConnectorAuthTypeENUM,
  FlowRun,
  OrganizationVault,
  PermissionENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  SecretAccessActorTypeENUM,
  SecretAccessLog,
  SecretAccessSourceENUM,
  SecretMadeForENUM,
  SecretRef,
} from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { ConnectorCategoryENUM } from '@kineticflux/shared-dto/enums/connectorCategory.enum';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { type SeededFixture, deleteSeededOrg, seedOrgAndFlow } from '../../../test/helpers/seedFixtures.js';
import { startControl, startVaultPod, type VaultPod } from '../../../test/helpers/vaultPod.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';

import { SecretAccessLogService } from '../../secretRefs/services/secretAccessLog.service.js';
import { SecretValuePurgeService } from '../../secretRefs/services/secretValuePurge.service.js';
import { VaultUnavailableException } from '../../secretRefs/services/vault.client.js';
import { RotatedSecretStore } from '../../connectors/internal/credentials/rotatedSecret.store.js';
import { reissueOAuthSecretAndUpsertInstance } from '../../connectors/services/reissueOAuthInstance.util.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { computeAdvisoryLockKey } from '../utils/advisoryLock.util.js';
import { encryptValue, sealUnderKey } from '../utils/envelope.util.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { PRE_MIGRATION_VERSION_META_KEY } from './orgVault.service.js';
import { withNewToken } from '../../../test/helpers/vaultToken.js';

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;
const OLD = 'key-lifecycle-old-token-0123456789-abcdefgh';
const NEW = 'key-lifecycle-new-token-9876543210-hgfedcba';

describeVault('the keys of an organization through rotate, resume, recover and migrate', () => {
  let a: VaultPod;
  let b: VaultPod;
  let c: VaultPod;
  let d: VaultPod;
  let ds: DataSource;
  const fixtures: SeededFixture[] = [];

  beforeAll(async () => {
    a = await startVaultPod();
    b = await startVaultPod();
    c = await startVaultPod();
    d = await startVaultPod();
    ds = await startControl();
  });
  afterEach(() => {
    for (const pod of [a, b, c, d]) pod.setHook(undefined);
  });
  afterAll(async () => {
    for (const f of fixtures) {
      for (const table of ['secret_access_logs', 'org_vault_recovery_shares', 'organization_vaults', 'flow_runs']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [f.org.organizationId]);
      await deleteSeededOrg(ds, f.org.organizationId);
    }
    await Promise.all([a, b, c, d].map((pod) => pod.close()));
    await ds.destroy();
  });

  async function org(n = 4, recovery?: { totalShares: number; threshold: number }, plaintext = false) {
    const f = await seedOrgAndFlow(ds);
    fixtures.push(f);
    const orgId = f.org.organizationId;
    const init = () => withNewToken(a.vault, OLD).initialize(orgId, { recovery }, f.seedUserId);
    let shares = plaintext ? undefined : (await init()).recoveryShares;
    const values = new Map<string, string>();
    for (let i = 0; i < n; i++) {
      const value = `value-${i}-${randomUUID()}`;
      const ref = await a.secrets.create(orgId, { name: `s${i}`, kind: SecretKindENUM.API_KEY, value }, f.seedUserId);
      values.set(ref.secretRefId, value);
    }
    if (plaintext) shares = (await init()).recoveryShares;
    return { f, orgId, userId: f.seedUserId, values, shares };
  }
  /** Every value can be read by an instance that knows nothing but what is stored, after the holder of `token` unlocks it. */
  async function expectAllReadable(o: { orgId: string; userId: string; values: Map<string, string> }, token: string) {
    b.forget();
    // Without the seal, so that the token really is what opens it.
    await ds.query(`UPDATE "organization_vaults" SET "sealedKDerived" = NULL, "sealedKekVersion" = NULL WHERE "organizationId" = $1`, [o.orgId]);
    expect(await b.vault.verifyToken(o.orgId, { orgToken: token }, o.userId)).toEqual({ valid: true });
    for (const [id, value] of o.values) await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe(value);
  }

  async function taskEnd(pod: VaultPod, from: number): Promise<void> {
    for (let i = 0; i < 1500; i++) {
      const end = pod.events.slice(from).find((e) => /\.(completed|failed)$/.test(e.type));
      if (end) {
        expect(end).toMatchObject({ type: expect.stringMatching(/completed$/) as unknown });
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('the task did not end');
  }
  async function runningRun(o: { f: SeededFixture; orgId: string; userId: string }): Promise<string> {
    const repo = ds.getRepository(FlowRun);
    const run = await repo.save(
      repo.create({
        organizationId: o.orgId,
        flowId: o.f.flow.flowId,
        actorUserId: o.userId,
        status: RunStatusENUM.RUNNING,
        heartbeatAt: new Date(),
        triggeredBy: RunTriggerENUM.MANUAL_UI,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    );
    return run.flowRunId;
  }

  describe('somebody verifies the token on the same instance while the keys are changed (svc-074-02, svc-076-01, svc-077-02)', () => {
    /** Run `during` once, right before the instance encrypts the second key for the new version. */
    const interrupt = (during: () => Promise<unknown>) => {
      let n = 0;
      a.setHook(async ({ kind, what }, when) => {
        if (kind === 'vault' && what === 'transitDecrypt' && when === 'after' && ++n === 2) {
          a.setHook(undefined);
          await during();
        }
      });
    };

    it.each(['rotate', 'recover', 'resume'])('%s', async (op) => {
      const o = await org(4, { totalShares: 3, threshold: 2 });
      if (op === 'resume') await withNewToken(a.vault, NEW).rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      interrupt(() => a.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId));
      if (op === 'rotate') await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      if (op === 'resume') await a.vault.resumeRotation(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      if (op === 'recover') await withNewToken(a.vault, NEW).recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId);
      await expectAllReadable(o, NEW);
    });
  });

  it('a recovery that fails part-way is completed by recovering again with the same shares (svc-074-03, svc-076-02, svc-077-01)', async () => {
    const o = await org(4, { totalShares: 3, threshold: 2 });
    a.setHook(({ kind, what }, when) => {
      if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vaults"') && what.includes('"rotatedAt"')) throw new Error('Postgres is down');
    });
    await expect(a.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId)).rejects.toThrow('Postgres is down');
    a.setHook(undefined);
    const done = await a.vault.recover(o.orgId, { shares: o.shares!.slice(1, 3) }, o.userId);
    await expectAllReadable(o, done.generatedToken!);
  });

  it('an audit write that fails after a migrated secret is stored does not lose the secret (svc-076-03, svc-077-03)', async () => {
    const f = await seedOrgAndFlow(ds);
    fixtures.push(f);
    const orgId = f.org.organizationId;
    const ref = await a.secrets.create(orgId, { name: 'plain', kind: SecretKindENUM.API_KEY, value: 'plain-value' }, f.seedUserId);
    await withNewToken(a.vault, OLD).initialize(orgId, {}, f.seedUserId);
    a.setHook(({ kind, what }, when) => {
      if (kind === 'sql' && when === 'before' && what.startsWith('INSERT INTO "secret_access_logs"')) throw new Error('disk full');
    });
    await a.vault.migrate(orgId, f.seedUserId);
    for (let i = 0; i < 200 && !a.events.some((e) => e.type === 'migration.completed' || e.type === 'migration.failed'); i++) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 300));
    a.setHook(undefined);
    await expectAllReadable({ orgId, userId: f.seedUserId, values: new Map([[ref.secretRefId, 'plain-value']]) }, OLD);
    await expect(ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: ref.secretRefId, organizationId: orgId })).resolves.toBeDefined();
    await expect(ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: orgId })).resolves.toMatchObject({ kekVersion: 1 });
  });

  describe('while secrets are read and written on other instances', () => {
    const N = 8;
    const run: Record<string, (o: Awaited<ReturnType<typeof org>>) => Promise<string>> = {
      rotate: async (o) => (await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).generatedToken!,
      'preview and commit': async (o) => {
        const { newToken } = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
        const from = a.events.length;
        await a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken }, o.userId);
        await taskEnd(a, from);
        return newToken;
      },
      'interrupted rotate and resume': async (o) => {
        let n = 0;
        a.setHook(({ kind, what }) => {
          if (kind === 'vault' && what === 'transitDecrypt' && ++n > N / 2) throw new Error('Vault is down');
        });
        await expect(a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toThrow('Vault is down');
        a.setHook(undefined);
        return (await a.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId)).generatedToken!;
      },
      recover: async (o) => (await a.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId)).generatedToken!,
      migrate: async (o) => {
        const from = a.events.length;
        await a.vault.migrate(o.orgId, o.userId);
        await taskEnd(a, from);
        return OLD;
      },
    };

    it.each(Object.keys(run))('%s: every read gives the value it should, every write succeeds and stays', async (name) => {
      const o = await org(N, { totalShares: 3, threshold: 2 }, name === 'migrate');
      let stop = false;
      let reads = 0;
      let writes = 0;
      const ids = [...o.values.keys()];
      /** Every value a secret has had, and how many of them are acknowledged. */
      const history = new Map(ids.map((id) => [id, { all: [o.values.get(id)!], done: 1 }]));
      const reader = async (pod: VaultPod, cold: boolean) => {
        for (let i = 0; !stop; i++) {
          const id = ids[i % N];
          if (cold) pod.forget();
          const h = history.get(id)!;
          const oldest = h.done - 1;
          const value = await pod.secrets.resolve(o.orgId, id);
          const at = h.all.indexOf(value);
          if (at < oldest) throw new Error(`read ${at === -1 ? 'something else' : 'an old value'} of ${id}`);
          reads++;
        }
      };
      const writer = async (pod: VaultPod, first: number) => {
        for (let i = first; !stop; i += 2) {
          const id = ids[i % N];
          const h = history.get(id)!;
          h.all.push(`written-${randomUUID()}`);
          await pod.secrets.update(o.orgId, id, { value: h.all.at(-1)! }, o.userId);
          h.done = h.all.length;
          writes++;
        }
      };
      const others = Promise.all([reader(b, false), reader(c, true), writer(c, 0), writer(d, 1)]);
      let token: string;
      try {
        token = await Promise.race([run[name](o), others.then(() => Promise.reject(new Error('stopped early')))]);
        // Some more on both sides of the end.
        for (let i = 0; i < 100 && (i < 4 || writes <= N || reads <= N); i++) await Promise.race([new Promise((r) => setTimeout(r, 50)), others]);
      } finally {
        stop = true;
      }
      await others;
      expect(reads).toBeGreaterThan(N);
      expect(writes).toBeGreaterThan(N);
      for (const [id, h] of history) o.values.set(id, h.all.at(-1)!);
      await expectAllReadable(o, token);
      const refs = await ds.getRepository(SecretRef).findBy({ organizationId: o.orgId });
      const { kekVersion } = await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: o.orgId });
      expect(new Set(refs.map((r) => r.kekVersion))).toEqual(new Set([kekVersion]));
    });
  });

  describe('between the moment a secret is written to Vault and the moment its row is stored', () => {
    /** `during` runs once, after the value is in Vault and before the transaction. */
    const interrupt = (during: () => Promise<unknown>) => {
      c.setHook(async ({ kind, what }, when) => {
        if (kind !== 'vault' || what !== 'kvWriteVersion' || when !== 'after') return;
        c.setHook(undefined);
        await during();
      });
    };
    const write = {
      create: async (o: Awaited<ReturnType<typeof org>>) => {
        const ref = await c.secrets.create(o.orgId, { name: 'new', kind: SecretKindENUM.API_KEY, value: 'new' }, o.userId);
        o.values.set(ref.secretRefId, 'new');
      },
      update: async (o: Awaited<ReturnType<typeof org>>) => {
        const [id] = o.values.keys();
        await c.secrets.update(o.orgId, id, { value: 'new' }, o.userId);
        o.values.set(id, 'new');
      },
    };

    it.each(['create', 'update'] as const)('%s: a whole rotation', async (op) => {
      const o = await org(2);
      interrupt(() => withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId));
      await write[op](o);
      await expectAllReadable(o, NEW);
    });

    it.each(['create', 'update'] as const)('%s: the sweep destroys the value, as if the write had taken too long', async (op) => {
      const o = await org(2);
      interrupt(async () => {
        await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1`, [o.orgId]);
        await b.sweeper.sweep();
      });
      await write[op](o);
      await expectAllReadable(o, OLD);
    });

    it.each(['create', 'update'] as const)('%s: a lock, which refuses it', async (op) => {
      const o = await org(2);
      interrupt(() => b.lock.lock(o.orgId));
      await expect(write[op](o)).rejects.toThrow(/VAULT_LOCKED/);
      await expectAllReadable(o, OLD);
      expect(await ds.getRepository(SecretRef).countBy({ organizationId: o.orgId })).toBe(2);
    });
  });

  it('a rotation that ends while an instance without the keys looks for them is not a locked vault', async () => {
    const o = await org(3);
    const run = await runningRun(o);
    const read: Array<(id: string) => Promise<string>> = [(id) => b.secrets.resolve(o.orgId, id), async (id) => (await b.vault.resolveSecretsForRun(run, [id], {})).secrets[id]];
    const tokens = [OLD, NEW, `${OLD}-2`];
    for (const [i, readOne] of read.entries()) {
      const change = { currentToken: tokens[i], newToken: tokens[i + 1] };
      a.setHook(({ kind, what }) => {
        if (kind === 'sql' && what.startsWith('UPDATE "organization_vaults"') && what.includes('"rotatedAt"')) throw new Error('Postgres is down');
      });
      await expect(withNewToken(a.vault, change.newToken).rotate(o.orgId, { currentToken: change.currentToken }, o.userId)).rejects.toThrow('Postgres is down');
      a.setHook(undefined);
      // Every secret is under the new key by now, and the vault still at the old one.
      b.forget();
      let ended = false;
      b.setHook(async ({ kind, what }, when) => {
        if (ended || kind !== 'sql' || when !== 'before' || !/^SELECT .* FROM "organization_vault_handovers"/s.test(what)) return;
        ended = true;
        await a.vault.resumeRotation(o.orgId, change, o.userId);
      });
      const [[id, value]] = [...o.values];
      await expect(readOne(id)).resolves.toBe(value);
      expect(ended).toBe(true);
      b.setHook(undefined);
    }
    await expectAllReadable(o, tokens[2]);
  });

  it('a lock in the middle of a rotation: a run in progress still gets every secret, nothing else does, and the token continues it (D14)', async () => {
    const o = await org(14);
    const run = await runningRun(o);
    let n = 0;
    a.setHook(async ({ kind, what }) => {
      // Ten are done at a time, so the first ten have the new key and the others the old one.
      if (kind === 'vault' && what === 'transitDecrypt' && ++n === 23) await b.lock.lock(o.orgId);
    });
    await expect(a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toThrow('VAULT_LOCKED_DURING_ROTATION');
    a.setHook(undefined);
    const versions = (await ds.getRepository(SecretRef).findBy({ organizationId: o.orgId })).map((r) => r.kekVersion);
    expect(new Set(versions)).toEqual(new Set([1, 2]));

    for (const pod of [a, b]) {
      pod.forget();
      const { secrets } = await pod.vault.resolveSecretsForRun(run, [...o.values.keys()], {});
      expect(new Map(Object.entries(secrets))).toEqual(o.values);
      await expect(pod.secrets.resolve(o.orgId, [...o.values.keys()][0])).rejects.toThrow(/VAULT_LOCKED/);
    }
    await expectAllReadable(o, OLD);
    const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
    await expectAllReadable(o, generatedToken!);
  });

  it('a run gets the new value of a secret at once, also on the instance that has the old one in memory (svc-075-03, svc-077-06)', async () => {
    const o = await org(1);
    const run = await runningRun(o);
    const [[id, value]] = [...o.values];
    const inRun = async () => (await b.vault.resolveSecretsForRun(run, [id], {})).secrets[id];
    expect(await inRun()).toBe(value);
    await b.secrets.update(o.orgId, id, { value: 'second' }, o.userId);
    expect(await inRun()).toBe('second');
    await a.secrets.update(o.orgId, id, { value: 'third' }, o.userId);
    expect(await inRun()).toBe('third');
  });

  it('a preview that nobody commits disables nothing for good, and can be cancelled (svc-077-08)', async () => {
    const o = await org(2, { totalShares: 3, threshold: 2 });
    await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
    b.forget();
    for (const [id, value] of o.values) await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe(value);
    const from = a.events.length;
    await a.vault.migrate(o.orgId, o.userId);
    await taskEnd(a, from);
    await expect(b.vault.cancelRotation(o.orgId, { currentToken: OLD }, o.userId)).resolves.toMatchObject({ kekVersion: 1 });
    await expect(a.vault.addRecoveryShares(o.orgId, { orgToken: OLD, totalShares: 3, threshold: 2 }, o.userId)).resolves.toMatchObject({ threshold: 2 });
    await expectAllReadable(o, OLD);
  });

  it('a preview after a commit that stopped half-way returns the token of that change instead of replacing it (svc-077-05)', async () => {
    const o = await org(12);
    const first = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
    let n = 0;
    a.setHook(({ kind, what }) => {
      if (kind === 'vault' && what === 'transitDecrypt' && ++n > 22) throw new Error('Vault is down');
    });
    const from = a.events.length;
    await a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: first.newToken }, o.userId);
    await expect(taskEnd(a, from)).rejects.toThrow();
    a.setHook(undefined);
    await expect(a.vault.cancelRotation(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 409 });
    const again = await b.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
    expect(again.newToken).toBe(first.newToken);
    const from2 = b.events.length;
    await b.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: again.newToken }, o.userId);
    await taskEnd(b, from2);
    await expectAllReadable(o, first.newToken);
  });

  it('the old token is verified during a commit: the vault still unseals itself afterwards (svc-077-09)', async () => {
    const o = await org(4);
    const { newToken } = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
    let n = 0;
    a.setHook(async ({ kind, what }, when) => {
      if (kind !== 'vault' || what !== 'transitDecrypt' || when !== 'after' || ++n !== 2) return;
      a.setHook(undefined);
      await a.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId);
    });
    const from = a.events.length;
    await a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken }, o.userId);
    await taskEnd(a, from);
    b.forget();
    for (const [id, value] of o.values) await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe(value);
    await expectAllReadable(o, newToken);
  });

  it('recovery shares work, whichever operation gave them out, and only the last ones (svc-076-04, svc-076-08, svc-077-07)', async () => {
    const o = await org(2, { totalShares: 3, threshold: 2 });
    const added = (await a.vault.addRecoveryShares(o.orgId, { orgToken: OLD, totalShares: 5, threshold: 3 }, o.userId)).shares;
    expect(added).toHaveLength(5);
    // Any three of the five, on a locked vault: it is unlocked too.
    await b.lock.lock(o.orgId);
    const first = await a.vault.recover(o.orgId, { shares: [added[4], added[0], added[2]] }, o.userId);
    await expect(ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: o.orgId })).resolves.toMatchObject({ status: 'ACTIVE', kekVersion: 2 });
    b.forget();
    for (const [id, value] of o.values) await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe(value);
    await expectAllReadable(o, first.generatedToken!);
    // The token has been used, so the shares before are worth nothing now.
    await expect(a.vault.recover(o.orgId, { shares: added.slice(0, 3) }, o.userId)).rejects.toMatchObject({ status: 422 });
    const second = await a.vault.recover(o.orgId, { shares: first.newShares!.slice(2) }, o.userId);
    await expectAllReadable(o, second.generatedToken!);
    const rotated = await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: second.generatedToken! }, o.userId);
    const third = await a.vault.recover(o.orgId, { shares: rotated.newShares!.slice(0, 3) }, o.userId);
    await expectAllReadable(o, third.generatedToken!);
  });

  /** An UPDATE past the triggers, which refuse to make a secret unreadable. */
  const damage = (sql: string, params: unknown[]) =>
    ds.transaction(async (em) => {
      await em.query(`SET LOCAL session_replication_role = replica`);
      await em.query(sql, params);
    });

  it('secrets that cannot be decrypted are all named, whatever is wrong with them, and a new value repairs each (svc-919-06)', async () => {
    const o = await org(4);
    const [refusedByVault, wrongKey, deleted] = [...o.values.keys()];
    await damage(`UPDATE "secret_refs" SET "wrappedDek" = 'vault:v1:bm90IGEga2V5' WHERE "secretRefId" = $1`, [refusedByVault]);
    await damage(`UPDATE "secret_refs" SET "wrappedDek" = $1 WHERE "secretRefId" = $2`, [await a.client.transitEncrypt(`org-kek-${o.orgId}`, Buffer.alloc(60, 7)), wrongKey]);
    // Deleted, but a flow still refers to it, so it is kept.
    await damage(`UPDATE "secret_refs" SET "isActive" = false, "wrappedDek" = 'vault:v1:bm90IGEga2V5' WHERE "secretRefId" = $1`, [deleted]);

    const err = (await withNewToken(a.vault, NEW)
      .rotate(o.orgId, { currentToken: OLD }, o.userId)
      .catch((e: unknown) => e)) as { status: number; response: { code: string; message: string; secrets: Array<{ secretRefId: string }> } };
    expect(err).toMatchObject({ status: 422, response: { code: 'SECRET_UNREADABLE' } });
    expect(err.response.secrets.map((x) => x.secretRefId).sort()).toEqual([refusedByVault, wrongKey, deleted].sort());
    for (const name of ['s0', 's1', 's2']) expect(err.response.message).toContain(`"${name}"`);

    for (const id of [refusedByVault, wrongKey, deleted]) {
      await b.secrets.setValue(o.orgId, id, `new-${id}`, { userId: o.userId, may: () => false });
      o.values.set(id, `new-${id}`);
    }
    await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
    expect(await ds.query(`SELECT "isActive" FROM "secret_refs" WHERE "secretRefId" = $1`, [deleted])).toEqual([{ isActive: false }]);
    o.values.delete(deleted);
    await expectAllReadable(o, NEW);
  });

  it('the unreadable Assist key of a person who has left can be deleted, and then the key can be changed (svc-944-01)', async () => {
    const o = await org(1);
    const { secretRefId } = await a.secrets.create(o.orgId, { name: `__assist_user_key__${randomUUID()}`, kind: SecretKindENUM.API_KEY, value: 'v' }, o.userId);
    await damage(`UPDATE "secret_refs" SET "wrappedDek" = 'vault:v1:bm90IGEga2V5' WHERE "secretRefId" = $1`, [secretRefId]);
    await expect(withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 422 });
    const owner = { userId: randomUUID(), may: (p: PermissionENUM) => p === PermissionENUM.ASSIST_ORG_CONFIGURE };
    await expect(b.secrets.setValue(o.orgId, secretRefId, 'mine', owner)).rejects.toMatchObject({ status: 403 });
    await b.secrets.softDelete(o.orgId, secretRefId, owner.userId, undefined, owner);
    await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
    await expectAllReadable(o, NEW);
  });

  it.each(['token-svc/billing-webhook-secret/x', '__assist_org_key__x', '__assist_user_key__x', 'connector-instance:x', 'an OAuth connection'])('a run does not get a secret of svc itself: %s (svc-944-05)', async (name) => {
    const o = await org(1);
    const { secretRefId } = await a.secrets.create(o.orgId, { name, kind: SecretKindENUM.API_KEY, value: 'v' }, o.userId);
    if (name === 'an OAuth connection') {
      const connector = await ds.getRepository(Connector).save({ vendor: `c-${randomUUID()}`, displayName: 'c', category: ConnectorCategoryENUM.OTHER, authType: ConnectorAuthTypeENUM.OAUTH2, allowedAuthTypes: [ConnectorAuthTypeENUM.OAUTH2] });
      await ds.query(`INSERT INTO "connector_instances" ("organizationId", "connectorId", "name", "secretRefId", "metadata") VALUES ($1, $2, 'c', $3, '{"oauthAccountId":"1"}')`, [o.orgId, connector.connectorId, secretRefId]);
    }
    const run = await runningRun(o);
    const own = [...o.values.keys()];
    await expect(b.vault.resolveSecretsForRun(run, own, {})).resolves.toEqual({ secrets: Object.fromEntries(o.values) });
    await expect(b.vault.resolveSecretsForRun(run, [...own, secretRefId], {})).rejects.toMatchObject({ status: 403, response: { code: 'SECRET_RESERVED' } });
    await ds.query(`DELETE FROM "connector_instances" WHERE "organizationId" = $1`, [o.orgId]);
  });

  it('while Vault is down, no secret is called unreadable', async () => {
    const o = await org(2);
    a.setHook(({ kind, what }) => {
      if (kind === 'vault' && what === 'transitDecrypt') throw new VaultUnavailableException('Vault is down', 0);
    });
    await expect(withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 503 });
    a.setHook(undefined);
    await expectAllReadable(o, OLD);
  });

  it('a secret that cannot be decrypted stops the rotation before anything is given up, and names itself', async () => {
    const o = await org(3);
    const [bad, ...good] = [...o.values.keys()];
    await damage(`UPDATE "secret_refs" SET "wrappedDek" = (SELECT "wrappedDek" FROM "secret_refs" WHERE "secretRefId" = $1) WHERE "secretRefId" = $2`, [good[0], bad]);
    // Made unreadable for real: the key of the first is now that of another, encrypted with a key nobody has.
    await damage(`UPDATE "secret_refs" SET "wrappedDek" = $1 WHERE "secretRefId" = $2`, [await a.client.transitEncrypt(`org-kek-${o.orgId}`, Buffer.alloc(60, 7)), bad]);
    await expect(withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 422, response: { code: 'SECRET_UNREADABLE', secrets: [expect.objectContaining({ secretRefId: bad })] } });
    o.values.delete(bad);
    await expectAllReadable(o, OLD);
    // A new value repairs it, and the rotation goes on where it stopped.
    await a.secrets.update(o.orgId, bad, { value: 'repaired' }, o.userId);
    o.values.set(bad, 'repaired');
    await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
    await expectAllReadable(o, NEW);
  });

  describe('the answer of initialize was lost (web-910-02)', () => {
    const KEY = 'k'.repeat(43);
    const recovery = { totalShares: 3, threshold: 2 };
    const fresh = async () => {
      const f = await seedOrgAndFlow(ds);
      fixtures.push(f);
      return { orgId: f.org.organizationId, userId: f.seedUserId };
    };
    const returns = (orgId: string) => ds.query<unknown[]>(`SELECT 1 FROM "secret_access_logs" WHERE "organizationId" = $1 AND "action" = 'KEK_INIT' AND "errorReason" = 'returned-again'`, [orgId]);
    const again = (o: { orgId: string }, userId: string, key: string | undefined, dto = {}) => b.vault.initialize(o.orgId, dto, userId, key);

    it('the same request of the same person gets the token and working shares again, with an audit entry', async () => {
      const o = await fresh();
      const first = await a.vault.initialize(o.orgId, { recovery }, o.userId, KEY);
      const second = await again(o, o.userId, KEY, { recovery });
      expect(second).toMatchObject({ orgVaultId: first.orgVaultId, status: 'ACTIVE', kekVersion: 1, sharesGenerated: 3, generatedToken: first.generatedToken });
      expect(second.recoveryShares).toHaveLength(3);
      expect(await returns(o.orgId)).toHaveLength(1);
      const { secretRefId } = await b.secrets.create(o.orgId, { name: 's', kind: SecretKindENUM.API_KEY, value: 'v' }, o.userId);
      const { generatedToken } = await b.vault.recover(o.orgId, { shares: second.recoveryShares!.slice(1) }, o.userId);
      await expectAllReadable({ ...o, values: new Map([[secretRefId, 'v']]) }, generatedToken!);
    });

    it('nobody else gets it: not another person, not another key, not a request without one', async () => {
      const o = await fresh();
      await a.vault.initialize(o.orgId, {}, o.userId, KEY);
      for (const [userId, key] of [
        [randomUUID(), KEY],
        [o.userId, 'x'.repeat(43)],
        [o.userId, undefined],
      ] as const) {
        await expect(again(o, userId, key)).rejects.toMatchObject({ status: 409 });
      }
      expect(await returns(o.orgId)).toHaveLength(0);
      const without = await fresh();
      await a.vault.initialize(without.orgId, {}, without.userId);
      await expect(again(without, without.userId, KEY)).rejects.toMatchObject({ status: 409 });
    });

    it('it is gone as soon as somebody has shown the token, and after ten minutes', async () => {
      const shown = await fresh();
      const { generatedToken } = await a.vault.initialize(shown.orgId, {}, shown.userId, KEY);
      await expect(b.vault.getStatus(shown.orgId)).resolves.toMatchObject({ newTokenUnconfirmedSince: expect.any(Date) as unknown });
      await b.vault.verifyToken(shown.orgId, { orgToken: generatedToken! }, shown.userId);
      await expect(again(shown, shown.userId, KEY)).rejects.toMatchObject({ status: 409 });

      const old = await fresh();
      await a.vault.initialize(old.orgId, {}, old.userId, KEY);
      await ds.query(`UPDATE "organization_vault_handovers" SET "completedAt" = "completedAt" - interval '10 minutes 1 second' WHERE "organizationId" = $1`, [old.orgId]);
      await expect(again(old, old.userId, KEY)).rejects.toMatchObject({ status: 409 });
      await b.sweeper.sweep();
      expect(await ds.query(`SELECT "sealedToken" FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [old.orgId])).toEqual([{ sealedToken: null }]);
    });

    it('a token that they had chosen themselves in a version before: the status does not warn (D80)', async () => {
      const o = await fresh();
      await a.vault.initialize(o.orgId, { recovery }, o.userId, KEY);
      await ds.query(`UPDATE "organization_vault_handovers" SET "returnTo" = replace("returnTo", 'init:', 'init-own:') WHERE "organizationId" = $1`, [o.orgId]);
      await expect(b.vault.getStatus(o.orgId)).resolves.toMatchObject({ newTokenUnconfirmedSince: null });
      expect((await again(o, o.userId, KEY, { recovery })).recoveryShares).toHaveLength(3);
    });

    it('initialize can be repeated after it failed at the end', async () => {
      const o = await fresh();
      a.setHook(({ kind, what }, when) => {
        if (kind === 'sql' && when === 'before' && what.startsWith('INSERT INTO "organization_vaults"')) throw new Error('Postgres is down');
      });
      await expect(a.vault.initialize(o.orgId, {}, o.userId, KEY)).rejects.toThrow('Postgres is down');
      a.setHook(undefined);
      const { generatedToken } = await again(o, o.userId, KEY);
      await expectAllReadable({ ...o, values: new Map() }, generatedToken!);
    });

    it('sent again while the first is still running, both get the same token', async () => {
      const o = await fresh();
      const [first, second] = await Promise.all([a.vault.initialize(o.orgId, { recovery }, o.userId, KEY), again(o, o.userId, KEY, { recovery })]);
      expect(second.generatedToken).toBe(first.generatedToken);
      await expectAllReadable({ ...o, values: new Map() }, first.generatedToken!);
    });
  });

  describe('how a background operation has ended (web-059-05, web-060-03)', () => {
    const ended = async (orgId: string, operationId: string) => {
      for (let i = 0; i < 500; i++) {
        const operation = await b.operations.get(orgId, operationId);
        if (operation.status !== 'running') return operation;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('it did not end');
    };
    const commit = async (o: { orgId: string; userId: string }) => {
      await withNewToken(a.vault, NEW).rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      return (await a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId)).operationId;
    };

    it('a rotation and a migration that succeed: running, then succeeded, never given up in between', async () => {
      const o = await org(3);
      expect(await b.operations.latest(o.orgId)).toBeNull();
      const seen = new Set<string>();
      const from = a.events.length;
      const operationId = await commit(o);
      while (!a.events.slice(from).some((e) => e.type === 'rotation.completed')) seen.add((await b.operations.get(o.orgId, operationId)).status);
      expect([...seen].filter((s) => s !== 'succeeded')).toEqual(['running']);
      // Stored before the event is sent.
      expect(await b.operations.get(o.orgId, operationId)).toEqual({ operationId, kind: 'rotation', status: 'succeeded', startedAt: expect.any(Date) as unknown, endedAt: expect.any(Date) as unknown, done: 3, failed: 0, total: 3, error: null });
      expect(JSON.stringify(await ds.query(`SELECT * FROM "organization_vault_operations" WHERE "organizationId" = $1`, [o.orgId]))).not.toMatch(new RegExp(`${OLD}|${NEW}`));
      const p = await org(2, undefined, true);
      const migration = await a.vault.migrate(p.orgId, p.userId);
      expect(await ended(p.orgId, migration.operationId)).toMatchObject({ kind: 'migration', status: 'succeeded', done: 2, failed: 0, total: 2 });
      await expect(b.operations.get(o.orgId, migration.operationId)).rejects.toMatchObject({ status: 404 });
      expect((await b.operations.latest(o.orgId))?.operationId).toBe(operationId);
    });

    it('failed: with the reason, and without the text of errors that svc does not know', async () => {
      const o = await org(2);
      await withNewToken(a.vault, NEW).rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      for (const [err, code] of [
        [new VaultUnavailableException('no route to 10.0.0.1', 0), 'VAULT_UNREACHABLE'],
        [new Error('password=hunter2'), 'INTERNAL_ERROR'],
      ] as const) {
        let started = false;
        a.setHook(({ kind }) => {
          if (kind === 'vault' && started) throw err;
        });
        const running = a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
        started = true;
        const { operationId } = await running;
        const operation = await ended(o.orgId, operationId);
        expect(operation).toMatchObject({ status: 'failed', done: 0, total: 2, error: { code } });
        expect(operation.error?.message).not.toMatch(/10\.0|hunter2/);
      }
      a.setHook(undefined);
      const [bad] = [...o.values.keys()];
      await damage(`UPDATE "secret_refs" SET "wrappedDek" = $1 WHERE "secretRefId" = $2`, [await a.client.transitEncrypt(`org-kek-${o.orgId}`, Buffer.alloc(60, 7)), bad]);
      const { operationId } = await a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      expect(await ended(o.orgId, operationId)).toMatchObject({ status: 'failed', error: { code: 'SECRET_UNREADABLE', secrets: [expect.objectContaining({ secretRefId: bad })] } });
    });

    it('a migration that leaves a secret behind has failed, with the numbers', async () => {
      const o = await org(3, undefined, true);
      let n = 0;
      a.setHook(({ kind, what }, when) => {
        if (kind === 'vault' && what === 'kvWriteVersion' && when === 'before' && n++ === 0) throw new Error('disk full');
      });
      const { operationId } = await a.vault.migrate(o.orgId, o.userId);
      expect(await ended(o.orgId, operationId)).toMatchObject({ status: 'failed', done: 2, failed: 1, total: 3, error: { code: 'MIGRATION_INCOMPLETE' } });
    });

    it('given up, when its server has died; a later one does not make it run again', async () => {
      const o = await org(2);
      let reached: () => void;
      const working = new Promise<void>((r) => (reached = r));
      c.setHook(({ kind, what }) => {
        if (kind === 'vault' && what === 'transitDecrypt') {
          reached();
          return new Promise(() => undefined); // for ever
        }
      });
      await withNewToken(a.vault, NEW).rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      const { operationId } = await c.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      await working;
      expect((await b.operations.get(o.orgId, operationId)).status).toBe('running');
      await c.restart(ds);
      expect(await b.operations.get(o.orgId, operationId)).toMatchObject({ status: 'given_up', endedAt: null, error: null });
      expect(await b.operations.latest(o.orgId)).toMatchObject({ operationId, status: 'given_up' });
      const next = await a.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      expect((await b.operations.get(o.orgId, operationId)).status).toBe('given_up');
      expect((await ended(o.orgId, next.operationId)).status).toBe('succeeded');
      await expectAllReadable(o, NEW);
    });

    it('the end is stored although the database fails for a moment', async () => {
      const o = await org(1);
      let n = 0;
      a.setHook(({ kind, what }, when) => {
        if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vault_operations"') && n++ < 2) throw new Error('Postgres is down');
      });
      expect((await ended(o.orgId, await commit(o))).status).toBe('succeeded');
      expect(n).toBe(3);
    });
  });

  describe('the answer of a key change was lost (svc-919-01)', () => {
    const audit = (orgId: string, actorId: string) =>
      ds.query<Array<{ action: string; errorReason: string | null }>>(`SELECT "action", "errorReason" FROM "secret_access_logs" WHERE "organizationId" = $1 AND "actorId" = $2 AND "succeeded" ORDER BY "createdAt"`, [orgId, actorId]);
    const age = (orgId: string, by: string) => ds.query(`UPDATE "organization_vault_handovers" SET "completedAt" = "completedAt" - $2::interval WHERE "organizationId" = $1`, [orgId, by]);
    const sealedParts = async (orgId: string) => {
      const rows = await ds.query<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "organization_vault_handovers" WHERE "organizationId" = $1 AND ("sealedToken" IS NOT NULL OR "sealedFromKey" IS NOT NULL)`, [orgId]);
      return rows[0].n;
    };

    it('rotate: the old token gets it again, each time with an audit entry of who asked', async () => {
      const o = await org(1);
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      const other = randomUUID();
      for (let i = 1; i <= 2; i++) {
        expect((await b.vault.rotate(o.orgId, { currentToken: OLD }, other)).generatedToken).toBe(generatedToken);
        expect(await audit(o.orgId, other)).toEqual(Array(i).fill({ action: 'KEK_ROTATE', errorReason: 'returned-again' }));
      }
      // No entry, no token.
      b.setHook(({ kind, what }, when) => {
        if (kind === 'sql' && when === 'before' && what.startsWith('INSERT INTO "secret_access_logs"')) throw new Error('disk full');
      });
      await expect(b.vault.rotate(o.orgId, { currentToken: OLD }, other)).rejects.toThrow('disk full');
    });

    it('rotate: also when the vault was locked in between, because without the new token it stays locked for ever (svc-919-04)', async () => {
      const o = await org(1);
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      await a.vault.adminLock(o.orgId, o.userId);
      expect((await b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).generatedToken).toBe(generatedToken);
      // The old token gets the new one, but opens nothing.
      await expect(b.vault.getStatus(o.orgId)).resolves.toMatchObject({ status: 'LOCKED' });
      await expect(b.secrets.resolve(o.orgId, [...o.values.keys()][0])).rejects.toMatchObject({ status: 409 });
      await expect(b.vault.rotate(o.orgId, { currentToken: NEW }, o.userId)).rejects.toMatchObject({ status: 409 });
      await expectAllReadable(o, generatedToken!);
    });

    it('rotate: also after five wrong tokens at verify-token, but the old token cannot be guessed here either (svc-921-02)', async () => {
      const o = await org(1);
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      b.forget();
      for (let i = 0; i < 5; i++) await b.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId);
      await expect(b.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId)).rejects.toMatchObject({ status: 429 });
      expect((await b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).generatedToken).toBe(generatedToken);
      for (let i = 0; i < 20; i++) await expect(b.vault.rotate(o.orgId, { currentToken: `guess-${i}-${NEW}` }, o.userId)).rejects.toMatchObject({ status: 429 });
      await expect(b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 429 });
      await expectAllReadable(o, generatedToken!);
    });

    it('resume: the same request with the old token gets it again, also when the vault was locked in between (svc-942-01)', async () => {
      const o = await org(2, { totalShares: 3, threshold: 2 });
      a.setHook(({ kind, what }, when) => {
        if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vaults"') && what.includes('"rotatedAt"')) throw new Error('Postgres is down');
      });
      await expect(a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toThrow('Postgres is down');
      a.setHook(undefined);
      const { generatedToken, kekVersion } = await a.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId);
      const again = await b.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId);
      expect(again).toMatchObject({ generatedToken, kekVersion });
      expect(again.newShares).toHaveLength(3);
      expect((await audit(o.orgId, o.userId)).at(-1)).toEqual({ action: 'KEK_ROTATE', errorReason: 'returned-again' });
      // Nobody else: not a wrong token, and not somebody who has only the new one.
      for (const dto of [{ currentToken: NEW }, { newToken: generatedToken }]) await expect(b.vault.resumeRotation(o.orgId, dto, o.userId)).rejects.toMatchObject({ status: 409, message: 'NO_ROTATION_IN_PROGRESS' });
      await a.vault.adminLock(o.orgId, o.userId);
      expect((await b.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId)).generatedToken).toBe(generatedToken);
      await expectAllReadable(o, generatedToken!);
      // It has been shown now.
      await expect(b.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 409 });
    });

    it('rotate: the recovery shares of the old key get it too, as the old token does (svc-921-02)', async () => {
      const o = await org(1, { totalShares: 3, threshold: 2 });
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      expect((await b.vault.recover(o.orgId, { shares: o.shares!.slice(1, 3) }, o.userId)).generatedToken).toBe(generatedToken);
      await expectAllReadable(o, generatedToken!);
    });

    describe('a recovery was interrupted, and the old token is still in use (svc-921-03)', () => {
      const interrupted = async () => {
        const o = await org(1, { totalShares: 3, threshold: 2 });
        a.setHook(({ kind, what }, when) => {
          if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vaults"') && what.includes('"rotatedAt"')) throw new Error('Postgres is down');
        });
        await expect(a.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId)).rejects.toThrow('Postgres is down');
        a.setHook(undefined);
        return o;
      };

      it.each(['resume', 'rotate'])('it cannot finish it with %s, without the new token (svc-925-02)', async (op) => {
        const o = await interrupted();
        const finish = op === 'resume' ? b.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId) : b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
        await expect(finish).rejects.toMatchObject({ status: 409, response: { code: 'RECOVERY_IN_PROGRESS' } });
        // Later than the time in which a lost answer is returned.
        await ds.query(`UPDATE "organization_vault_handovers" SET "createdAt" = "createdAt" - interval '1 day' WHERE "organizationId" = $1`, [o.orgId]);
        const { generatedToken } = await b.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId);
        await expectAllReadable(o, generatedToken!);
      });

      it('it can finish it with resume when it is sent with the new token', async () => {
        const o = await org(1, { totalShares: 3, threshold: 2 });
        a.setHook(({ kind, what }, when) => {
          if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vaults"') && what.includes('"rotatedAt"')) throw new Error('Postgres is down');
        });
        await expect(withNewToken(a.vault, NEW).recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId)).rejects.toThrow('Postgres is down');
        a.setHook(undefined);
        await b.vault.resumeRotation(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
        await expectAllReadable(o, NEW);
      });

      it('a preview does not show the new token to it', async () => {
        const o = await interrupted();
        await expect(b.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 409, response: { code: 'RECOVERY_IN_PROGRESS' } });
        const { generatedToken } = await b.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId);
        await expectAllReadable(o, generatedToken!);
      });
    });

    it('the status says that nobody has shown the new token yet, also when it cannot be returned any more', async () => {
      const o = await org(1);
      const since = async () => (await b.vault.getStatus(o.orgId)).newTokenUnconfirmedSince;
      await expect(since()).resolves.toBeNull();
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      await expect(since()).resolves.toBeInstanceOf(Date);
      await age(o.orgId, '1 day');
      await b.sweeper.sweep();
      await expect(since()).resolves.toBeInstanceOf(Date);
      await expectAllReadable(o, generatedToken!);
      await expect(since()).resolves.toBeNull();
      // A token that the caller of resume sent is known to them.
      await withNewToken(a.vault, NEW).rotatePreview(o.orgId, { currentToken: generatedToken! }, o.userId);
      await a.vault.resumeRotation(o.orgId, { newToken: NEW }, o.userId);
      await expect(since()).resolves.toBeNull();
    });

    it('for ten minutes only, by the clock of the database, and then it is gone without any request', async () => {
      const o = await org(1);
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      await age(o.orgId, '9 minutes 50 seconds');
      await b.sweeper.sweep();
      expect((await b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).generatedToken).toBe(generatedToken);
      await age(o.orgId, '11 seconds');
      await expect(b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 422 });
      expect(await sealedParts(o.orgId)).toBe(1);
      await b.sweeper.sweep();
      expect(await sealedParts(o.orgId)).toBe(0);
      await expectAllReadable(o, generatedToken!);
    });

    it('recover: nothing for the old token, nor for shares other than the ones that were used', async () => {
      const o = await org(1, { totalShares: 3, threshold: 2 });
      const done = await a.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId);
      await expect(b.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 422 });
      await expect(b.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 422 });
      await expect(b.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 409 });
      // Whoever has the old token can make shares of its key.
      await expect(b.vault.recover(o.orgId, { shares: o.shares!.slice(1, 3) }, o.userId)).rejects.toMatchObject({ status: 422 });
      const other = randomUUID();
      const again = await b.vault.recover(o.orgId, { shares: [o.shares![1], o.shares![0]] }, other);
      expect(again.generatedToken).toBe(done.generatedToken);
      expect(await audit(o.orgId, other)).toEqual([{ action: 'KEK_RECOVER', errorReason: 'returned-again' }]);
      await age(o.orgId, '10 minutes');
      await expect(b.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2) }, o.userId)).rejects.toMatchObject({ status: 422 });
      await expectAllReadable(o, done.generatedToken!);
    });

    it.each(['verify', 'rotate', 'preview', 'recovery shares', 'recover with the new shares'])('the first use of the new token ends it, also when what it was used for fails: %s', async (use) => {
      const o = await org(1, { totalShares: 3, threshold: 2 });
      const { generatedToken: token, newShares } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      const uses: Record<string, () => Promise<unknown>> = {
        verify: () => b.vault.verifyToken(o.orgId, { orgToken: token! }, o.userId),
        rotate: () => b.vault.rotate(o.orgId, { currentToken: token! }, o.userId),
        preview: () => b.vault.rotatePreview(o.orgId, { currentToken: token! }, o.userId),
        'recovery shares': () => b.vault.addRecoveryShares(o.orgId, { orgToken: token!, totalShares: 3, threshold: 2 }, o.userId),
        'recover with the new shares': () => b.vault.recover(o.orgId, { shares: newShares!.slice(0, 2) }, o.userId),
      };
      b.setHook(({ kind, what }, when) => {
        if (kind === 'vault') throw new Error('Vault is down');
        if (kind === 'sql' && when === 'before' && /^(INSERT INTO|DELETE FROM) "org_vault_recovery_shares"/.test(what)) throw new Error('disk full');
      });
      await uses[use]().catch(() => undefined);
      b.setHook(undefined);
      await expect(a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toMatchObject({ status: 422 });
      await expectAllReadable(o, token!);
    });

    it('the new token does not work as long as its first use cannot be recorded', async () => {
      const o = await org(1);
      const { generatedToken } = await a.vault.rotate(o.orgId, { currentToken: OLD }, o.userId);
      b.setHook(({ kind, what }, when) => {
        if (kind === 'sql' && when === 'before' && what.startsWith('DELETE FROM "organization_vault_handovers"')) throw new Error('disk full');
      });
      await expect(b.vault.verifyToken(o.orgId, { orgToken: generatedToken! }, o.userId)).rejects.toThrow('disk full');
      b.setHook(undefined);
      await expectAllReadable(o, generatedToken!);
    });
  });

  describe('a write that comes late (svc-919-02)', () => {
    /** `during` runs once on the way of `c`, right after its value is in Vault. */
    const freeze = (during: () => Promise<unknown>) => {
      c.setHook(async ({ kind, what }, when) => {
        if (kind !== 'vault' || what !== 'kvWriteVersion' || when !== 'after') return;
        c.setHook(undefined);
        await during();
      });
    };
    const stored = async (orgId: string): Promise<string[]> => {
      const res = await fetch(`${process.env.VAULT_ADDR}/v1/secret/metadata/orgs/${orgId}?list=true`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } });
      return ((await res.json()) as { data: { keys: string[] } }).data.keys;
    };

    it('does not replace a newer value, and leaves nothing behind', async () => {
      const o = await org(1);
      const [id] = o.values.keys();
      let before = 0;
      freeze(async () => {
        await b.secrets.update(o.orgId, id, { value: 'newer' }, o.userId);
        before = (await stored(o.orgId)).length;
      });
      await expect(c.secrets.update(o.orgId, id, { value: 'late' }, o.userId)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'SECRET_VALUE_SUPERSEDED' }) as unknown });
      // It is listed, and goes when no write can be using it any more.
      await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 second' WHERE "organizationId" = $1 AND NOT "wasInUse"`, [o.orgId]);
      await b.sweeper.sweep();
      expect(await stored(o.orgId)).toHaveLength(before - 1);
      o.values.set(id, 'newer');
      await expectAllReadable(o, OLD);
    });

    describe('many at once, on a pool of ten connections (svc-101-03)', () => {
      let audited: VaultPod;
      beforeAll(async () => {
        audited = await startVaultPod({ audit: true });
      });
      afterAll(() => audited.close());
      const deletes = (orgId: string) => ds.query<unknown[]>(`SELECT 1 FROM "secret_access_logs" WHERE "organizationId" = $1 AND "action" = 'DELETE' AND "succeeded"`, [orgId]);
      /** How long somebody else has waited for a connection while `work` ran. */
      const longestWait = async (work: Promise<unknown>) => {
        let ended = false;
        const done = work.finally(() => (ended = true));
        done.catch(() => undefined);
        let longest = 0;
        while (!ended) {
          const from = performance.now();
          await audited.ds.query('SELECT 1');
          longest = Math.max(longest, performance.now() - from);
          await new Promise((r) => setTimeout(r, 20));
        }
        await done;
        return longest;
      };

      it('30 new values for one secret: one is stored, and nobody waits for a connection', async () => {
        const o = await org(1);
        const [id] = o.values.keys();
        await audited.secrets.resolve(o.orgId, id).catch(() => audited.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId));
        let results: Array<PromiseSettledResult<unknown>> = [];
        const wait = await longestWait(Promise.allSettled(Array.from({ length: 30 }, (_, i) => audited.secrets.update(o.orgId, id, { value: `new-${i}` }, o.userId))).then((r) => (results = r)));
        expect(wait).toBeLessThan(3000);
        const stored = results.findIndex((r) => r.status === 'fulfilled');
        expect(results.filter((r) => r.status === 'rejected').map((r) => (r.reason as { response: { code: string } }).response?.code)).toEqual(Array(29).fill('SECRET_VALUE_SUPERSEDED'));
        o.values.set(id, `new-${stored}`);
        await expectAllReadable(o, OLD);
      });

      it('30 old values destroyed: each has its audit entry', async () => {
        const o = await org(1);
        const purges = new SecretValuePurgeService(audited.ds, audited.client, new SecretAccessLogService(audited.ds.getRepository(SecretAccessLog)));
        const paths = await Promise.all(Array.from({ length: 30 }, () => purges.reserve(o.orgId)));
        const wait = await longestWait(Promise.all(paths.map((path) => purges.purge(o.orgId, path))));
        expect(wait).toBeLessThan(3000);
        expect(await deletes(o.orgId)).toHaveLength(30);
      });

      it('the old values of an organization that is gone: destroyed, with an audit entry, and off the list (svc-944-06)', async () => {
        const purges = new SecretValuePurgeService(audited.ds, audited.client, new SecretAccessLogService(audited.ds.getRepository(SecretAccessLog)));
        const gone = randomUUID();
        const path = await purges.reserve(gone);
        await audited.client.kvWriteVersion(path, 'left behind');
        const before = new Date();
        await expect(purges.purge(gone, path)).resolves.toBe('done');
        expect(await ds.query(`SELECT 1 FROM "secret_value_purges" WHERE "organizationId" = $1`, [gone])).toEqual([]);
        expect(await stored(gone).catch(() => [])).toEqual([]);
        expect(await ds.query(`SELECT "succeeded" FROM "secret_access_logs" WHERE "organizationId" IS NULL AND "action" = 'DELETE' AND "createdAt" >= $1`, [before])).toEqual([{ succeeded: true }]);
      });

      it('an old value that Vault does not destroy: the failure is in the audit log too, and it is tried again', async () => {
        const o = await org(1);
        const purges = new SecretValuePurgeService(audited.ds, audited.client, new SecretAccessLogService(audited.ds.getRepository(SecretAccessLog)));
        const path = await purges.reserve(o.orgId);
        audited.setHook(({ kind, what }) => {
          if (kind === 'vault' && what === 'kvDeleteMetadata') throw new VaultUnavailableException('Vault is down', 0);
        });
        try {
          await expect(purges.purge(o.orgId, path)).resolves.toBe('vault is down');
        } finally {
          audited.setHook(undefined);
        }
        expect(await ds.query(`SELECT "succeeded", "errorReason" FROM "secret_access_logs" WHERE "organizationId" = $1 AND "action" = 'DELETE'`, [o.orgId])).toEqual([{ succeeded: false, errorReason: 'Vault unreachable' }]);
        await expect(purges.purge(o.orgId, path)).resolves.toBe('done');
        expect(await deletes(o.orgId)).toHaveLength(1);
      });
    });

    it('is not taken for late because the secret was encrypted or got a new key meanwhile', async () => {
      const o = await org(2, undefined, true);
      const [plain, other] = o.values.keys();
      freeze(async () => {
        const from = a.events.length;
        await a.vault.migrate(o.orgId, o.userId);
        await taskEnd(a, from);
      });
      await c.secrets.update(o.orgId, plain, { value: 'one' }, o.userId);
      freeze(() => withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId));
      await c.secrets.update(o.orgId, other, { value: 'two' }, o.userId);
      o.values.set(plain, 'one').set(other, 'two');
      await expectAllReadable(o, NEW);
    });

    describe('a renewed OAuth token', () => {
      const kept = new Map<string, string>();
      const redis = {
        set: (key: string, value: string) => Promise.resolve(void kept.set(key, value)),
        get: (key: string) => Promise.resolve(kept.get(key) ?? null),
        mget: (...keys: string[]) => Promise.resolve(keys.map((key) => kept.get(key) ?? null)),
        eval: (_script: string, _n: number, key: string, copy: string) => Promise.resolve(kept.get(key) === copy ? Number(kept.delete(key)) : 0),
      } as unknown as Redis;
      // The lease is still there, so only the check of the value is left.
      const leased = () => Promise.resolve(true);
      const storeOf = (pod: VaultPod) => new RotatedSecretStore(redis, pod.secrets);

      it.each(['after the value is in Vault', 'before the write starts'])('its server freezes %s, and another one renews it again', async (when) => {
        const o = await org(1);
        const [[id, t1]] = [...o.values];
        const renewAgain = async () => {
          const now = await storeOf(b).latest(o.orgId, id, await b.secrets.resolve(o.orgId, id), leased);
          expect(now.value).toBe('T2');
          await storeOf(b).save(o.orgId, id, now.stored, 'T3', 'system', leased);
        };
        if (when.startsWith('after')) freeze(renewAgain);
        else {
          let first = true;
          c.setHook(async () => {
            if (!first) return;
            first = false;
            await renewAgain();
          });
        }
        await expect(storeOf(c).save(o.orgId, id, t1, 'T2', 'system', leased)).resolves.toBe('T3');
        await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe('T3');
        await expect(storeOf(b).latest(o.orgId, id, 'T3', leased)).resolves.toEqual({ value: 'T3', stored: 'T3' });
      });

      it('two servers store the same one', async () => {
        const o = await org(1);
        const [[id, t1]] = [...o.values];
        await storeOf(b).save(o.orgId, id, t1, 'T2', 'system', leased);
        await expect(storeOf(c).save(o.orgId, id, t1, 'T2', 'system', leased)).resolves.toBe('T2');
        await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe('T2');
      });
    });
  });

  describe('an earlier version of svc runs at the same time (svc-919-03)', () => {
    /** The statements of its rotate, as of 354aae81. */
    const begin = (orgId: string, version: number) => ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { pendingKekVersion: version, pendingCanaryCiphertext: 'canary of a key only it knows' });
    const rewrap = (orgId: string, secretRefId: string, version: number) => ds.getRepository(SecretRef).update({ secretRefId, organizationId: orgId }, { wrappedDek: 'under a key only it knows', kekVersion: version });
    const finalize = async (orgId: string, version: number) => {
      const { pendingCanaryCiphertext } = await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: orgId });
      return ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { kekVersion: version, canaryCiphertext: pendingCanaryCiphertext, pendingCanaryCiphertext: () => 'NULL', pendingKekVersion: () => 'NULL', rotatedAt: new Date() });
    };

    it('its rotation is refused at the first step, and nothing has changed', async () => {
      const o = await org(2);
      await expect(begin(o.orgId, 2)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await expectAllReadable(o, OLD);
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      await expect(begin(o.orgId, 3)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await expectAllReadable(o, NEW);
    });

    it('it cannot replace, continue or end a change of the present version', async () => {
      const o = await org(2);
      const { newToken, pendingKekVersion } = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      await expect(begin(o.orgId, pendingKekVersion)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await expect(rewrap(o.orgId, [...o.values.keys()][0], pendingKekVersion)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await expect(finalize(o.orgId, pendingKekVersion)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await a.vault.resumeRotation(o.orgId, { newToken }, o.userId);
      await expectAllReadable(o, newToken);
    });

    /**
     * What its update does with an encrypted value, statement by statement (as of
     * 61016ab4): it reads the secret, then `during`, then it takes its two locks,
     * writes the new value to the path it has read, and saves. TypeORM reads the
     * row again for that, and writes the columns that differ. Refused, it brings
     * back what was at the path.
     */
    async function oldUpdate(o: { orgId: string }, secretRefId: string, value: string, during: () => Promise<unknown> = () => Promise.resolve()) {
      const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId, organizationId: o.orgId });
      const { transitKeyName } = await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: o.orgId });
      await during();
      const session = ds.createQueryRunner();
      const locks = [computeAdvisoryLockKey(o.orgId, 'rotation'), computeAdvisoryLockKey(secretRefId, 'secretref-update')];
      try {
        const [{ free }] = (await session.query('SELECT pg_try_advisory_lock_shared($1) AS free', [locks[0]])) as Array<{ free: boolean }>;
        if (!free) throw new Error('ROTATION_IN_PROGRESS');
        await session.query('SELECT pg_advisory_lock($1)', [locks[1]]);
        const dek = randomBytes(32);
        const wrappedDek = await sealUnderKey(b.client, transitKeyName, dek, deriveKDerived(OLD, o.orgId));
        const version = await b.client.kvReadVersion(ref.vaultPath).then(
          (now) => now.version,
          () => undefined,
        );
        await b.client.kvWriteVersion(ref.vaultPath, encryptValue(value, dek));
        Object.assign(ref, { wrappedDek, kekVersion: 1, migrationState: SecretRefMigrationStateENUM.PHASE2 });
        try {
          return await ds.transaction((em) => em.save(SecretRef, ref));
        } catch (err) {
          if (version !== undefined) await b.client.kvRollback(ref.vaultPath, version);
          throw err;
        }
      } finally {
        await session.query('SELECT pg_advisory_unlock_all()');
        await session.release();
      }
    }

    it('its update does not bring back a path that the secret has left (svc-921-01)', async () => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      await expect(
        oldUpdate(o, id, 'late', async () => {
          await a.secrets.update(o.orgId, id, { value: 'newer' }, o.userId);
          await a.vault.destroyOldData(o.orgId, o.userId);
        }),
      ).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      o.values.set(id, 'newer');
      await expectAllReadable(o, OLD);
    });

    it('its update does not bring back a path that the migration has left (svc-921-01)', async () => {
      const o = await org(1, undefined, true);
      const [id] = [...o.values.keys()];
      await expect(
        oldUpdate(o, id, 'late', async () => {
          const from = a.events.length;
          await a.vault.migrate(o.orgId, o.userId);
          await taskEnd(a, from);
        }),
      ).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      expect((await b.secrets.findActiveInOrg(o.orgId, id))!.migrationState).toBe('PHASE2');
    });

    it('its update counts as a newer value for a write of the present version (svc-921-01, svc-930-01)', async () => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      let first = true;
      c.setHook(async ({ kind, what }, when) => {
        if (!first || kind !== 'vault' || what !== 'kvWriteVersion' || when !== 'after') return;
        first = false;
        await oldUpdate(o, id, 'newer');
      });
      await expect(c.secrets.update(o.orgId, id, { value: 'late' }, o.userId)).rejects.toMatchObject({ response: { code: 'SECRET_VALUE_SUPERSEDED' } });
      o.values.set(id, 'newer');
      await expectAllReadable(o, OLD);
    });

    it('both store values in turn, and each value stays until the next (svc-930-01)', async () => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      for (const [i, write] of [oldUpdate, null, oldUpdate, oldUpdate, null].entries()) {
        const value = `renewed-${i}`;
        if (write) await write(o, id, value);
        else await a.secrets.update(o.orgId, id, { value }, o.userId);
        o.values.set(id, value);
        await expectAllReadable(o, OLD);
      }
    });

    /** Both wait for the row of the secret, which a third connection holds, in this order. */
    async function atOnce(o: { orgId: string }, secretRefId: string, ...writes: Array<() => Promise<unknown>>) {
      const waiting = async () => (await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length;
      const holder = ds.createQueryRunner();
      const running: Array<Promise<unknown>> = [];
      try {
        await holder.startTransaction();
        await holder.query(`SELECT 1 FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2 FOR UPDATE`, [secretRefId, o.orgId]);
        for (const [i, write] of writes.entries()) {
          running.push(
            write().then(
              () => 'done',
              (err: Error) => err.message,
            ),
          );
          while ((await waiting()) <= i) await new Promise((r) => setTimeout(r, 10));
        }
      } finally {
        await holder.commitTransaction();
        await holder.release();
      }
      return Promise.all(running);
    }

    it.each(['the present one first', 'the earlier one first'])('both store a value at the same moment, %s: the secret stays readable, and only a refused value is not there (svc-928-01, svc-930-01)', async (order) => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      const present = () => a.secrets.update(o.orgId, id, { value: 'of the present one' }, o.userId);
      const earlier = () => oldUpdate(o, id, 'of the earlier one');
      if (order.startsWith('the present')) {
        expect(await atOnce(o, id, present, earlier)).toEqual(['done', expect.stringContaining('VAULT_KEY_CHANGE_REFUSED')]);
        o.values.set(id, 'of the present one');
      } else {
        expect(await atOnce(o, id, earlier, present)).toEqual(['done', expect.stringContaining('has got a newer value meanwhile')]);
        o.values.set(id, 'of the earlier one');
      }
      await expectAllReadable(o, OLD);
      // It tries again, and then its value is stored.
      await oldUpdate(o, id, 'again');
      o.values.set(id, 'again');
      await expectAllReadable(o, OLD);
    });

    it('its write that has the lock of the secret and waits for the vault does not block the end of a key change (svc-934-02)', async () => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      const earlier = ds.createQueryRunner();
      let sharing: Promise<unknown> | undefined;
      let ends = 0;
      a.setHook(async ({ kind, what }, when) => {
        if (kind !== 'sql' || !/FROM "organization_vaults".*FOR UPDATE$/s.test(what)) return;
        // The change begins with the same lock, so this is about the first one after that: the end.
        if (when === 'before' && ++ends === 2) {
          // One secret is under the old key again, and another write of it has begun.
          await a.secrets.update(o.orgId, id, { value: 'newer' }, o.userId);
          await earlier.startTransaction();
          await earlier.query('SELECT pg_advisory_xact_lock($1)', [computeAdvisoryLockKey(id, 'secretref-update')]);
        }
        if (when === 'after' && ends === 2) {
          sharing = earlier.query(`SELECT 1 FROM "organization_vaults" WHERE "organizationId" = $1 FOR SHARE`, [o.orgId]).then(() => earlier.commitTransaction());
          sharing.catch(() => undefined);
        }
      });
      try {
        await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
        expect(sharing).toBeDefined();
        await sharing;
      } finally {
        if (earlier.isTransactionActive) await earlier.rollbackTransaction();
        await earlier.release();
      }
      o.values.set(id, 'newer');
      await expectAllReadable(o, NEW);
    });

    describe('when the rotation lock was lost with its session, which normally keeps its updates apart from the whole operation (svc-930-01)', () => {
      let lost: VaultPod;
      beforeAll(async () => {
        lost = await startVaultPod({ withoutLock: true });
      });
      afterAll(() => lost.close());
      const orders = ['the present one first', 'the earlier one first'];

      it.each(orders)('it encrypts a plaintext while the present version migrates it, %s', async (order) => {
        const o = await org(1, undefined, true);
        const [id] = [...o.values.keys()];
        await lost.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId);
        const from = lost.events.length;
        const migrate = async () => {
          await lost.vault.migrate(o.orgId, o.userId);
          for (let i = 0; i < 1500 && !lost.events.slice(from).some((e) => /\.(completed|failed)$/.test(e.type)); i++) await new Promise((r) => setTimeout(r, 10));
        };
        const earlier = () => oldUpdate(o, id, 'of the earlier one');
        const [first, second] = order.startsWith('the present') ? await atOnce(o, id, migrate, earlier) : await atOnce(o, id, earlier, migrate);
        if (order.startsWith('the present')) expect([first, second]).toEqual(['done', expect.stringContaining('VAULT_KEY_CHANGE_REFUSED')]);
        else {
          expect([first, second]).toEqual(['done', 'done']);
          o.values.set(id, 'of the earlier one');
        }
        await expectAllReadable(o, OLD);
      });

      it.each(orders)('it stores a value while the key of the secret is changed, %s', async (order) => {
        const o = await org(1);
        const [id] = [...o.values.keys()];
        await lost.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId);
        const rotate = () => withNewToken(lost.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
        const earlier = () => oldUpdate(o, id, 'of the earlier one');
        const results = order.startsWith('the present') ? await atOnce(o, id, rotate, earlier) : (await atOnce(o, id, earlier, rotate)).reverse();
        expect(results[0]).toBe('done');
        if (results[1] === 'done') o.values.set(id, 'of the earlier one');
        else expect(results[1]).toContain('VAULT_KEY_CHANGE_REFUSED');
        await expectAllReadable(o, NEW);
      });
    });

    it.each(['the write first', 'the earlier one first'])('it stores a plaintext, for which it takes no lock, while the present version stores one, %s: one of the two is there (svc-930-01)', async (order) => {
      const f = await seedOrgAndFlow(ds);
      fixtures.push(f);
      const orgId = f.org.organizationId;
      const { secretRefId: id } = await a.secrets.create(orgId, { name: 'plain', kind: SecretKindENUM.API_KEY, value: 'before' }, f.seedUserId);
      const present = () => a.secrets.update(orgId, id, { value: 'of the present one' }, f.seedUserId);
      const earlier = async () => {
        const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: orgId });
        await b.client.write(ref.vaultPath, 'of the earlier one', { organizationId: orgId, secretRefId: id, actorType: SecretAccessActorTypeENUM.USER, actorId: f.seedUserId, source: SecretAccessSourceENUM.SVC });
        await ds.getRepository(SecretRef).save({ ...ref, name: 'renamed' });
      };
      const results = order.startsWith('the write') ? await atOnce({ orgId }, id, present, earlier) : (await atOnce({ orgId }, id, earlier, present)).reverse();
      const value = await b.secrets.resolve(orgId, id);
      expect(['of the present one', 'of the earlier one']).toContain(value);
      expect(results).toContain('done');
      // Whoever was told that it is stored last is right.
      if (results[0] !== 'done') expect(value).toBe('of the earlier one');
      if (results[1] !== 'done') expect(value).toBe('of the present one');
    });

    it('its sweep gives up a migration while the present version stores a value: that value stays (svc-930-01)', async () => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      const seen = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId });
      await a.secrets.update(o.orgId, id, { value: 'newer' }, o.userId);
      // It saw the secret as MIGRATING. Vault first, then the row, by its id only.
      await b.client.kvWriteVersion(seen.vaultPath, 'the plaintext of before');
      await expect(ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: o.orgId }, { migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: () => 'NULL', kekVersion: () => 'NULL' })).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      // And the plaintext versions that it still has to destroy are at the path it has seen.
      await b.client.kvDestroyVersions(seen.vaultPath, [1]);
      await ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: o.orgId }, { pendingKvDestroyVersion: () => 'NULL' });
      o.values.set(id, 'newer');
      await expectAllReadable(o, OLD);
    });

    it.each(['the write first', 'the deletion first'])('it deletes a secret while the present version stores a value, %s: no value stays in Vault (svc-928-01)', async (order) => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId });
      const write = () => a.secrets.update(o.orgId, id, { value: 'newer' }, o.userId);
      const remove = async () => {
        await ds.getRepository(SecretRef).delete({ secretRefId: id });
        await b.client.kvDeleteMetadata(ref.vaultPath, { organizationId: o.orgId, actorType: SecretAccessActorTypeENUM.USER, actorId: o.userId, source: SecretAccessSourceENUM.SVC });
      };
      if (order.startsWith('the write')) expect(await atOnce(o, id, write, remove)).toEqual(['done', 'done']);
      else expect(await atOnce(o, id, remove, write)).toEqual(['done', 'SecretRef not found']);
      await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1`, [o.orgId]);
      await b.sweeper.sweep();
      const res = await fetch(`${process.env.VAULT_ADDR}/v1/secret/metadata/orgs/${o.orgId}?list=true`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } });
      expect(res.status).toBe(404);
    });

    it.each([
      ['begin', { migrationState: SecretRefMigrationStateENUM.MIGRATING }],
      ['undo', { migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: () => 'NULL', kekVersion: () => 'NULL' }],
    ])('its migration cannot %s with a secret that the present version has encrypted meanwhile (svc-928-01)', async (_step, changes) => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      await expect(ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: o.orgId }, changes)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await expectAllReadable(o, OLD);
    });

    it('its migration cannot begin with a plaintext either (svc-934-02)', async () => {
      const o = await org(1, undefined, true);
      const [id] = [...o.values.keys()];
      await expect(ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: o.orgId }, { migrationState: SecretRefMigrationStateENUM.MIGRATING })).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      await expectAllReadable(o, OLD);
    });

    it.each(['update', 'create'])('its %s does not store a secret under a key that is gone', async (op) => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      const rotate = () => withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      if (op === 'update') {
        const { version } = await b.client.kvReadVersion((await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId })).vaultPath);
        await expect(oldUpdate(o, id, 'late', rotate)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
        // Refused, it brings back what was at the path.
        await b.client.kvRollback((await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId })).vaultPath, version);
      } else {
        const ref = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId });
        await rotate();
        await expect(ds.getRepository(SecretRef).save({ ...ref, secretRefId: randomUUID(), name: 'late' })).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      }
      await expectAllReadable(o, NEW);
    });

    it('saying that it follows the rules is not enough to change the key of a secret: there must be a handover to that key (svc-921-07)', async () => {
      const o = await org(1);
      const [id] = [...o.values.keys()];
      const claim = (version: number) =>
        ds.transaction(async (em) => {
          await em.query(`SELECT set_config('kf.vault_key_change', $1, true)`, [o.orgId]);
          await em.query(`UPDATE "secret_refs" SET "kekVersion" = $2 WHERE "secretRefId" = $1`, [id, version]);
        });
      await expect(claim(2)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
      const { pendingKekVersion } = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      await expect(claim(pendingKekVersion + 1)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
    });

    it('no change of the key ends while a secret is still under the key before, whoever ends it', async () => {
      const o = await org(2);
      const { pendingKekVersion } = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      await ds.query(`UPDATE "organization_vault_handovers" SET "completedAt" = now() WHERE "organizationId" = $1`, [o.orgId]);
      await expect(finalize(o.orgId, pendingKekVersion)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
    });
  });

  describe('what a change leaves behind (svc-919-05, svc-919-09)', () => {
    const minVersion = async (orgId: string) => a.client.transitReadMinDecryptionVersion(`org-kek-${orgId}`);
    const pathOf = async (id: string) => (await ds.query<Array<{ vaultPath: string }>>(`SELECT "vaultPath" FROM "secret_refs" WHERE "secretRefId" = $1`, [id]))[0].vaultPath;
    const exists = (path: string) =>
      a.client.kvReadVersion(path).then(
        () => true,
        () => false,
      );
    /** As if `by` had passed since everything that the organization has left behind. */
    const later = async (orgId: string, by: string) => {
      for (const table of ['secret_value_purges', 'organization_vault_kek_retirements']) await ds.query(`UPDATE "${table}" SET "destroyAfter" = "destroyAfter" - $2::interval WHERE "organizationId" = $1`, [orgId, by]);
    };
    const migrate = async (o: { orgId: string; userId: string }) => {
      const from = a.events.length;
      await a.vault.migrate(o.orgId, o.userId);
      await taskEnd(a, from);
    };

    it('the database of before a rotation, a new value, a migration and a deletion still opens everything, after a failover or from a backup', async () => {
      const o = await org(4, undefined, true);
      const [plain, , updated, deleted] = [...o.values.keys()];
      // Two encrypted secrets, two that are still plaintext.
      for (const id of [updated, deleted]) await a.secrets.update(o.orgId, id, { value: o.values.get(id)! }, o.userId);
      const backup = { vault: await ds.query<object[]>(`SELECT * FROM "organization_vaults" WHERE "organizationId" = $1`, [o.orgId]), refs: await ds.query<object[]>(`SELECT * FROM "secret_refs" WHERE "organizationId" = $1`, [o.orgId]) };

      await migrate(o);
      await a.secrets.update(o.orgId, updated, { value: 'newer' }, o.userId);
      await a.secrets.softDelete(o.orgId, deleted, o.userId);
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      await later(o.orgId, '6 days 23 hours');
      await b.sweeper.sweep();
      await expect(b.vault.getStatus(o.orgId)).resolves.toMatchObject({ oldData: { values: 6, plaintextValues: 4, oldKeyUsable: true, destroyedBy: expect.any(Date) as unknown } });
      await expect(b.secrets.resolve(o.orgId, updated)).resolves.toBe('newer');

      for (const [table, rows] of [
        ['organization_vaults', backup.vault],
        ['secret_refs', backup.refs],
      ] as const) {
        await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [o.orgId]);
        await ds.query(`INSERT INTO "${table}" SELECT * FROM jsonb_populate_recordset(NULL::"${table}", $1::jsonb)`, [JSON.stringify(rows)]);
      }
      expect(await pathOf(plain)).toBeDefined();
      await expectAllReadable(o, OLD);
    });

    it('is destroyed after the set time, and the status says until when it exists', async () => {
      const o = await org(2);
      const [updated] = [...o.values.keys()];
      const before = await pathOf(updated);
      await a.secrets.update(o.orgId, updated, { value: 'newer' }, o.userId);
      o.values.set(updated, 'newer');
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      const { oldData } = await b.vault.getStatus(o.orgId);
      expect(oldData).toMatchObject({ values: 1, plaintextValues: 0, oldKeyUsable: true });
      expect((oldData.destroyedBy!.getTime() - Date.now()) / 86_400_000).toBeCloseTo(7, 1);
      expect(await minVersion(o.orgId)).toBe(1);
      await later(o.orgId, '7 days');
      await b.sweeper.sweep();
      expect(await exists(before)).toBe(false);
      expect(await minVersion(o.orgId)).toBe(2);
      expect((await b.vault.getStatus(o.orgId)).oldData).toEqual({ values: 0, plaintextValues: 0, oldKeyUsable: false, destroyedBy: null });
      await expectAllReadable(o, NEW);
    });

    it('is destroyed at once on demand, because something has leaked, and nothing that is in use', async () => {
      const o = await org(3, undefined, true);
      const before = await Promise.all([...o.values.keys()].map(pathOf));
      await migrate(o);
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      const admin = randomUUID();
      await expect(b.vault.destroyOldData(o.orgId, admin)).resolves.toEqual({ values: 0, plaintextValues: 0, oldKeyUsable: false, destroyedBy: null });
      for (const path of before) expect(await exists(path)).toBe(false);
      expect(await minVersion(o.orgId)).toBe(2);
      expect(await ds.query(`SELECT "action", "errorReason" FROM "secret_access_logs" WHERE "organizationId" = $1 AND "actorId" = $2`, [o.orgId, admin])).toEqual([{ action: 'DELETE', errorReason: 'destroy-old-data' }]);
      await expectAllReadable(o, NEW);
    });

    it('on demand while Vault is down: says what is left, and the sweep does it without waiting', async () => {
      const o = await org(2);
      for (const id of o.values.keys()) {
        await a.secrets.update(o.orgId, id, { value: `newer-${id}` }, o.userId);
        o.values.set(id, `newer-${id}`);
      }
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      b.setHook(({ kind }) => {
        if (kind === 'vault') throw new Error('Vault is down');
      });
      const left = await b.vault.destroyOldData(o.orgId, o.userId);
      expect(left).toMatchObject({ values: 2, oldKeyUsable: true });
      expect(left.destroyedBy!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      b.setHook(undefined);
      await b.sweeper.sweep();
      expect((await b.vault.getStatus(o.orgId)).oldData).toMatchObject({ values: 0, oldKeyUsable: false });
      await expectAllReadable(o, NEW);
    });

    it('on demand in the middle of a change: what the change still needs stays', async () => {
      const o = await org(12);
      a.setHook(({ kind, what }, when) => {
        if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vaults"') && what.includes('"rotatedAt"')) throw new Error('Postgres is down');
      });
      await expect(withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId)).rejects.toThrow('Postgres is down');
      a.setHook(undefined);
      await b.vault.destroyOldData(o.orgId, o.userId);
      expect(await minVersion(o.orgId)).toBe(1);
      await expectAllReadable(o, OLD);
      await b.vault.resumeRotation(o.orgId, { currentToken: OLD }, o.userId);
      await expectAllReadable(o, NEW);
    });

    it('a listed path that a secret uses is taken off the list, not destroyed', async () => {
      const o = await org(1);
      const path = await pathOf([...o.values.keys()][0]);
      await ds.query(`INSERT INTO "secret_value_purges" ("vaultPath", "organizationId", "destroyAfter") VALUES ($1, $2, now() - interval '1 day')`, [path, o.orgId]);
      await b.sweeper.sweep();
      expect(await ds.query(`SELECT 1 FROM "secret_value_purges" WHERE "vaultPath" = $1`, [path])).toEqual([]);
      await expectAllReadable(o, OLD);
    });

    it('a migrated secret and its audit entry are stored together or not at all', async () => {
      const o = await org(2, undefined, true);
      const [unlucky] = [...o.values.keys()];
      const state = () =>
        ds.query<Array<{ migrationState: string; audits: number }>>(
          `SELECT r."migrationState", (SELECT count(*)::int FROM "secret_access_logs" l WHERE l."secretRefId" = r."secretRefId" AND l."action" = 'MIGRATION_WRAP' AND l."succeeded") AS "audits" FROM "secret_refs" r WHERE r."organizationId" = $1 ORDER BY r."secretRefId" = $2 DESC`,
          [o.orgId, unlucky],
        );
      await ds.query(`CREATE FUNCTION kf_test_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
      await ds.query(`CREATE TRIGGER kf_test_refuse_audit BEFORE INSERT ON "secret_access_logs" FOR EACH ROW WHEN (NEW."secretRefId" = '${unlucky}' AND NEW."action" = 'MIGRATION_WRAP' AND NEW."succeeded") EXECUTE FUNCTION kf_test_refuse_audit()`);
      try {
        await migrate(o);
        expect(await state()).toEqual([
          { migrationState: 'PHASE1', audits: 0 },
          { migrationState: 'PHASE2', audits: 1 },
        ]);
      } finally {
        await ds.query(`DROP FUNCTION kf_test_refuse_audit() CASCADE`);
      }
      await migrate(o);
      expect(await state()).toEqual(Array(2).fill({ migrationState: 'PHASE2', audits: 1 }));
      await expectAllReadable(o, OLD);
    });

    it('a server that freezes while it retires old keys cannot bring them back for long', async () => {
      const o = await org(1);
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      await later(o.orgId, '7 days');
      let thaw!: () => void;
      const frozen = new Promise<void>((resolve) => (thaw = resolve));
      let reached!: () => void;
      const isFrozen = new Promise<void>((resolve) => (reached = resolve));
      c.setHook(async ({ kind, what }, when) => {
        if (kind !== 'vault' || what !== 'transitConfigKey' || when !== 'before') return;
        c.setHook(undefined);
        reached();
        await frozen;
      });
      const late = c.sweeper.sweep().catch(() => undefined);
      await isFrozen;
      // Postgres has given up its session, so nothing holds the others back.
      await ds.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction' AND pid <> pg_backend_pid() AND datname = current_database()`);
      const last = await a.vault.rotate(o.orgId, { currentToken: NEW }, o.userId);
      await later(o.orgId, '7 days');
      await b.sweeper.sweep();
      expect(await minVersion(o.orgId)).toBe(3);
      thaw();
      await late;
      // Transit cannot compare and set, so the late request does lower it.
      expect(await minVersion(o.orgId)).toBe(2);
      await ds.query(`UPDATE "organization_vault_kek_retirements" SET "checkedAt" = "checkedAt" - interval '1 day' WHERE "organizationId" = $1`, [o.orgId]);
      await b.sweeper.sweep();
      expect(await minVersion(o.orgId)).toBe(3);
      await expectAllReadable(o, last.generatedToken!);
    });

    it('a version that a secret still uses is not retired, whatever the list says (svc-919-09, svc-934-02)', async () => {
      const o = await org(2);
      const [[id, value]] = [...o.values];
      const [before] = await ds.query<Array<{ wrappedDek: string }>>(`SELECT "wrappedDek" FROM "secret_refs" WHERE "secretRefId" = $1`, [id]);
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      // As in a database that was put together from two states.
      await damage(`UPDATE "secret_refs" SET "wrappedDek" = $2, "kekVersion" = 1 WHERE "secretRefId" = $1`, [id, before.wrappedDek]);
      await later(o.orgId, '7 days');
      await b.sweeper.sweep();
      expect(await minVersion(o.orgId)).toBeLessThan(2);
      // Its value can still be read, so it can be repaired. Then the version goes.
      await b.secrets.setValue(o.orgId, id, value, { userId: o.userId, may: () => false });
      await b.sweeper.sweep();
      expect(await minVersion(o.orgId)).toBe(2);
      await expectAllReadable(o, NEW);
    });

    it('a version that is retired already is never brought back', async () => {
      const o = await org(1);
      await withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId);
      const last = await a.vault.rotate(o.orgId, { currentToken: NEW }, o.userId);
      await a.client.transitConfigKey(`org-kek-${o.orgId}`, { minDecryptionVersion: 3 });
      await ds.query(`UPDATE "organization_vault_kek_retirements" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1 AND "kekVersion" = 2`, [o.orgId]);
      await b.sweeper.sweep();
      expect(await minVersion(o.orgId)).toBe(3);
      await expectAllReadable(o, last.generatedToken!);
    });
  });

  describe('what an earlier version of svc left behind', () => {
    let old: VaultPod;
    beforeAll(async () => {
      // Its migration needed rights in Vault that the runbook does not give.
      old = await startVaultPod({ root: true });
    });
    afterAll(() => old.close());

    /** A secret whose migration stopped after `written`, with the plaintext at version 2 (1 was an earlier value). */
    async function stuck(written: boolean, recorded: boolean) {
      const o = await org(0);
      const secretRefId = randomUUID();
      const vaultPath = `orgs/${o.orgId}/${secretRefId}`;
      await old.client.kvWriteVersion(vaultPath, 'an older value');
      await old.client.kvWriteVersion(vaultPath, 'the value');
      if (recorded) await old.client.kvWriteCustomMetadata(vaultPath, { [PRE_MIGRATION_VERSION_META_KEY]: '2' });
      if (written) await old.client.kvWriteVersion(vaultPath, Buffer.concat([Buffer.alloc(28, 9), Buffer.from('the value')]).toString('base64'));
      await ds.query(
        `INSERT INTO "secret_refs" ("secretRefId", "organizationId", "name", "kind", "vaultPath", "isActive", "migrationState", "wrappedDek", "kekVersion", "updatedDate")
         VALUES ($1, $2, 'stuck', 'API_KEY', $3, true, 'MIGRATING', NULL, NULL, now() - interval '1 hour')`,
        [secretRefId, o.orgId, vaultPath],
      );
      return { ...o, secretRefId, vaultPath, values: new Map([[secretRefId, 'the value']]) };
    }

    it.each([
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ])('a half-migrated secret gets its value back (ciphertext written: %s, version recorded: %s; svc-101-05)', async (written, recorded) => {
      const o = await stuck(written, recorded);
      await expect(b.secrets.resolve(o.orgId, o.secretRefId)).rejects.toMatchObject({ status: 503 });
      // Stopped between Vault and the row, it must not roll back once more to something older.
      old.setHook(({ kind, what }) => {
        if (kind === 'sql' && what.startsWith('UPDATE "secret_refs"')) throw new Error('Postgres is down');
      });
      await old.sweeper.sweep();
      old.setHook(undefined);
      await ds.query(`UPDATE "secret_refs" SET "updatedDate" = now() - interval '10 minutes' WHERE "secretRefId" = $1`, [o.secretRefId]);
      await old.sweeper.sweep();
      await expect(b.secrets.resolve(o.orgId, o.secretRefId)).resolves.toBe('the value');
      const from = a.events.length;
      await a.vault.migrate(o.orgId, o.userId);
      await taskEnd(a, from);
      await expectAllReadable(o, OLD);
    });

    it('the plaintext of a migrated secret is destroyed in every version, and the secret stays readable', async () => {
      const o = await org(1);
      const [[secretRefId, value]] = [...o.values];
      const { vaultPath } = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId, organizationId: o.orgId });
      const { value: encrypted } = await old.client.kvReadVersion(vaultPath);
      const plainPath = `orgs/${o.orgId}/${randomUUID()}`;
      await old.client.kvWriteVersion(plainPath, 'an older value');
      await old.client.kvWriteVersion(plainPath, value);
      await old.client.kvWriteVersion(plainPath, encrypted);
      await ds.transaction(async (em) => {
        await em.query(`SELECT set_config('kf.secret_value_move', $1, true)`, [o.orgId]);
        await em.query(`UPDATE "secret_refs" SET "vaultPath" = $1, "pendingKvDestroyVersion" = 2, "updatedDate" = now() - interval '10 minutes' WHERE "secretRefId" = $2`, [plainPath, secretRefId]);
      });
      await old.sweeper.sweep();
      for (const version of [1, 2]) await expect(old.client.kvReadVersion(plainPath, version)).rejects.toThrow();
      await expectAllReadable(o, OLD);
    });
  });

  describe('plaintext below the current version at the paths of before the upgrade (svc-075-04)', () => {
    /** As an earlier version leaves it: everything at one path that ends in the id of the secret, the last version encrypted. */
    async function inPlace(versions: string[], n = 1) {
      const o = await org(n);
      const paths: string[] = [];
      for (const [secretRefId] of o.values) {
        const { vaultPath } = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId, organizationId: o.orgId });
        const oldPath = `orgs/${o.orgId}/${secretRefId}`;
        for (const v of versions) await a.client.kvWriteVersion(oldPath, v);
        await a.client.kvWriteVersion(oldPath, (await a.client.kvReadVersion(vaultPath)).value);
        await ds.transaction(async (em) => {
          await em.query(`SELECT set_config('kf.secret_value_move', $1, true)`, [o.orgId]);
          await em.query(`UPDATE "secret_refs" SET "vaultPath" = $1 WHERE "secretRefId" = $2`, [oldPath, secretRefId]);
        });
        paths.push(oldPath);
      }
      return { ...o, paths };
    }
    const pathOf = async (o: { orgId: string }, secretRefId: string) => (await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId, organizationId: o.orgId })).vaultPath;
    const gone = async (path: string, versions: number[]) => {
      for (const v of versions) await expect(a.client.kvReadVersion(path, v)).rejects.toThrow();
    };

    it('the secret leaves the path, which is destroyed when its time has come; a second sweep does nothing', async () => {
      const o = await inPlace(['PLAIN1', 'PLAIN2'], 2);
      const [id] = [...o.values.keys()];
      await b.sweeper.sweep();
      const moved = await pathOf(o, id);
      expect(o.paths).not.toContain(moved);
      // A backup of before still opens it.
      expect((await a.client.kvReadVersion(o.paths[0], 2)).value).toBe('PLAIN2');
      await expect(b.vault.getStatus(o.orgId)).resolves.toMatchObject({ oldData: { plaintextValues: 2 } });
      await b.sweeper.sweep();
      expect(await pathOf(o, id)).toBe(moved);
      await a.vault.destroyOldData(o.orgId, o.userId);
      for (const path of o.paths) await gone(path, [1, 2, 3]);
      await expectAllReadable(o, OLD);
      expect(await ds.query(`SELECT 1 FROM "secret_value_purges" WHERE "organizationId" = $1`, [o.orgId])).toEqual([]);
    });

    it('to destroy all old data on demand does not need the sweep before it', async () => {
      const o = await inPlace(['PLAIN1']);
      await expect(b.vault.destroyOldData(o.orgId, o.userId)).resolves.toMatchObject({ values: 0, plaintextValues: 0 });
      await gone(o.paths[0], [1, 2]);
      await expectAllReadable(o, OLD);
    });

    it('stays where it is when the current version cannot be decrypted: one below it may be the last copy', async () => {
      const o = await inPlace(['PLAIN1']);
      const [id] = [...o.values.keys()];
      await a.client.kvWriteVersion(o.paths[0], Buffer.alloc(60, 3).toString('base64')); // written, but the process died before the row
      await b.sweeper.sweep();
      expect(await pathOf(o, id)).toBe(o.paths[0]);
      expect(await ds.query(`SELECT 1 FROM "secret_value_purges" WHERE "organizationId" = $1`, [o.orgId])).toEqual([]);
    });

    it('stays when an earlier svc stores a new value at the same path during the move (svc-960-02)', async () => {
      const o = await inPlace(['PLAIN1'], 2);
      const [id, other] = [...o.values.keys()];
      const newer = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: other, organizationId: o.orgId });
      const { value } = await a.client.kvReadVersion(newer.vaultPath);
      let done = false;
      b.setHook(async ({ kind, what }, when) => {
        if (kind !== 'vault' || what !== 'kvWriteVersion' || when !== 'after' || done) return;
        done = true;
        for (const [i, secretRefId] of [id, other].entries()) {
          await a.client.kvWriteVersion(o.paths[i], value);
          await ds.query(`UPDATE "secret_refs" SET "wrappedDek" = $1 WHERE "secretRefId" = $2`, [newer.wrappedDek, secretRefId]);
        }
      });
      await b.sweeper.sweep();
      b.setHook(undefined);
      expect(done).toBe(true);
      o.values.set(id, o.values.get(other)!);
      await expectAllReadable(o, OLD);
    });

    it('stays while the vault is locked, and when it gets a new value meanwhile that one counts', async () => {
      const o = await inPlace(['PLAIN1']);
      const [id] = [...o.values.keys()];
      await a.vault.adminLock(o.orgId, o.userId);
      await b.sweeper.sweep();
      expect(await pathOf(o, id)).toBe(o.paths[0]);
      await a.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId);
      let done = false;
      b.setHook(async ({ kind, what }, when) => {
        if (kind !== 'vault' || what !== 'kvWriteVersion' || when !== 'after' || done) return;
        done = true;
        await a.secrets.update(o.orgId, id, { value: 'newer' }, o.userId);
      });
      await b.sweeper.sweep();
      b.setHook(undefined);
      expect(done).toBe(true);
      o.values.set(id, 'newer');
      await expectAllReadable(o, OLD);
      await a.vault.destroyOldData(o.orgId, o.userId);
      await gone(o.paths[0], [1, 2]);
      await expectAllReadable(o, OLD);
    });

    it('also when the key is changed at the same time', async () => {
      const o = await inPlace(['PLAIN1'], 6);
      await Promise.all([b.sweeper.sweep(), withNewToken(a.vault, NEW).rotate(o.orgId, { currentToken: OLD }, o.userId)]);
      await expectAllReadable(o, NEW);
      await b.sweeper.sweep();
      await a.vault.destroyOldData(o.orgId, o.userId);
      for (const path of o.paths) await gone(path, [1, 2]);
      await expectAllReadable(o, NEW);
    });
  });

  describe('an earlier version of svc stores a plaintext at the path the secret has (svc-925-07)', () => {
    /** It happens right after `pod` has written the value to the new path, before the database knows of that. */
    const meanwhile = (pod: VaultPod, during: () => Promise<unknown>) => {
      pod.setHook(async ({ kind, what }, when) => {
        if (kind !== 'vault' || when !== 'after' || !['kvWriteVersion', 'WRITE', 'write'].includes(what)) return;
        pod.setHook(undefined);
        await during();
      });
    };
    async function plainOrg() {
      const f = await seedOrgAndFlow(ds);
      fixtures.push(f);
      const orgId = f.org.organizationId;
      const { secretRefId, vaultPath } = await a.secrets.create(orgId, { name: 's', kind: SecretKindENUM.API_KEY, value: 'first' }, f.seedUserId);
      return { orgId, userId: f.seedUserId, secretRefId, vaultPath };
    }

    it('a late new value does not replace it', async () => {
      const o = await plainOrg();
      let written = false;
      meanwhile(a, async () => {
        written = true;
        await b.client.kvWriteVersion(o.vaultPath, 'newer');
      });
      await expect(a.secrets.update(o.orgId, o.secretRefId, { value: 'late' }, o.userId)).rejects.toMatchObject({ response: { code: 'SECRET_VALUE_SUPERSEDED' } });
      expect(written).toBe(true);
      await expect(b.secrets.resolve(o.orgId, o.secretRefId)).resolves.toBe('newer');
    });

    it('the move into a vault does not either, and works when it is repeated', async () => {
      const o = await plainOrg();
      let written = false;
      await withNewToken(b.vault, OLD).initialize(o.orgId, {}, o.userId);
      await a.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId);
      meanwhile(a, async () => {
        written = true;
        await b.client.kvWriteVersion(o.vaultPath, 'newer');
      });
      const settled = async (from: number) => {
        while (!a.events.slice(from).some((e) => /\.(completed|failed)$/.test(e.type))) await new Promise((r) => setTimeout(r, 20));
      };
      let from = a.events.length;
      await a.vault.migrate(o.orgId, o.userId);
      await settled(from);
      expect(written).toBe(true);
      await expect(b.secrets.resolve(o.orgId, o.secretRefId)).resolves.toBe('newer');
      from = a.events.length;
      await a.vault.migrate(o.orgId, o.userId);
      await settled(from);
      await expect(ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: o.secretRefId, organizationId: o.orgId })).resolves.toMatchObject({ migrationState: SecretRefMigrationStateENUM.PHASE2 });
      await expect(b.secrets.resolve(o.orgId, o.secretRefId)).resolves.toBe('newer');
    });
  });

  it('a value that is written after its path was given up is destroyed all the same (svc-925-06)', async () => {
    const o = await org(1);
    const [[id]] = [...o.values];
    a.setHook(async ({ kind, what }, when) => {
      if (kind !== 'vault' || when !== 'before' || what !== 'kvWriteVersion') return;
      a.setHook(undefined);
      // The process was frozen, and the sweep has been here meanwhile.
      await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1`, [o.orgId]);
      await b.sweeper.sweep();
    });
    await a.secrets.update(o.orgId, id, { value: 'new' }, o.userId);
    o.values.set(id, 'new');
    await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1`, [o.orgId]);
    await b.sweeper.sweep();
    const res = await fetch(`${process.env.VAULT_ADDR}/v1/secret/metadata/orgs/${o.orgId}?list=true`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } });
    const { vaultPath } = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId });
    expect(((await res.json()) as { data: { keys: string[] } }).data.keys.map((k) => `orgs/${o.orgId}/${k}`)).toEqual([vaultPath]);
    await expectAllReadable(o, OLD);
  });

  it('a reconnect and the last step of a key change do not wait for each other (svc-928-02)', async () => {
    const o = await org(1);
    const [id] = [...o.values.keys()];
    const { name } = await ds.getRepository(SecretRef).findOneByOrFail({ secretRefId: id, organizationId: o.orgId });
    await ds.getRepository(SecretRef).update({ secretRefId: id, organizationId: o.orgId }, { madeFor: SecretMadeForENUM.OAUTH });
    let lastStep: Promise<unknown> | undefined;
    c.setHook(async ({ kind, what }, when) => {
      if (lastStep || kind !== 'sql' || when !== 'after' || !what.startsWith('UPDATE "secret_refs"')) return;
      // It has the secret now. The other one takes the vault, and then the secrets that are left.
      lastStep = ds.transaction(async (em) => {
        await em.query(`SELECT 1 FROM "organization_vaults" WHERE "organizationId" = $1 FOR UPDATE`, [o.orgId]);
        await em.query(`UPDATE "secret_refs" SET "updatedDate" = now() WHERE "organizationId" = $1`, [o.orgId]);
      });
      lastStep.catch(() => undefined);
      while ((await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length === 0) await new Promise((r) => setTimeout(r, 10));
    });
    const reissued = await c.secrets.reissueActive(o.orgId, { name, kind: SecretKindENUM.API_KEY, value: 'newer', madeFor: SecretMadeForENUM.OAUTH }, o.userId, (_em, secret) => Promise.resolve(secret.secretRefId));
    await lastStep;
    o.values.clear();
    o.values.set(reissued, 'newer');
    await expectAllReadable(o, OLD);
  });

  it('30 OAuth connections are renewed at once, by one instance with its pool of 10 (svc-919-08)', async () => {
    const vendor = `vendor-${randomUUID()}`;
    const { connectorId } = await ds.getRepository(Connector).save({ vendor, displayName: vendor, category: ConnectorCategoryENUM.OTHER, authType: ConnectorAuthTypeENUM.OAUTH2, allowedAuthTypes: [ConnectorAuthTypeENUM.OAUTH2] });
    try {
      const orgs = await Promise.all([org(1), org(1), org(1)]);
      const deps = { secretRefService: a.secrets, events: { emit: () => true } as unknown as KFEventEmitterV2 };
      const connect = async (round: string) => {
        const done = await Promise.allSettled(
          Array.from({ length: 30 }, async (_, i) => {
            const o = orgs[i % orgs.length];
            const secretValue = `${round}-${i}`;
            const { connectorInstanceId, secretRefId } = await reissueOAuthSecretAndUpsertInstance(deps, {
              organizationId: o.orgId,
              userId: o.userId,
              renews: undefined,
              connectorId,
              account: { id: `account-${i}` },
              secretName: `${vendor} — account-${i}`,
              secretValue,
              instanceName: `account ${i}`,
              authType: ConnectorAuthTypeENUM.OAUTH2,
              metadata: {},
              eventSource: 'test',
            });
            o.values.set(secretRefId!, secretValue);
            return connectorInstanceId;
          }),
        );
        expect(done.filter((r) => r.status === 'rejected').map((r) => String(r.reason))).toEqual([]);
        return done.map((r) => (r as PromiseFulfilledResult<string>).value);
      };
      const made = await connect('first');
      for (const o of orgs) o.values.clear(); // renewing replaces the secrets
      expect(await connect('second')).toEqual(made);
      for (const o of orgs) await expectAllReadable(o, OLD);
    } finally {
      await ds.query(`DELETE FROM "connector_instances" WHERE "connectorId" = $1`, [connectorId]);
      await ds.query(`DELETE FROM "connectors" WHERE "connectorId" = $1`, [connectorId]);
    }
  }, 180_000);
});
