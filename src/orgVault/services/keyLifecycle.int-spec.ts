import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { FlowRun, OrganizationVault, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { type SeededFixture, deleteSeededOrg, seedOrgAndFlow } from '../../../test/helpers/seedFixtures.js';
import { startControl, startVaultPod, type VaultPod } from '../../../test/helpers/vaultPod.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';

import { RotatedSecretStore } from '../../connectors/internal/credentials/rotatedSecret.store.js';
import { PRE_MIGRATION_VERSION_META_KEY } from './orgVault.service.js';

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
    const init = () => a.vault.initialize(orgId, { orgToken: OLD, recovery }, f.seedUserId);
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
      if (op === 'resume') await a.vault.rotatePreview(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      interrupt(() => a.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId));
      if (op === 'rotate') await a.vault.rotate(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      if (op === 'resume') await a.vault.resumeRotation(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
      if (op === 'recover') await a.vault.recover(o.orgId, { shares: o.shares!.slice(0, 2), newToken: NEW }, o.userId);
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
    await a.vault.initialize(orgId, { orgToken: OLD }, f.seedUserId);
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
      interrupt(() => a.vault.rotate(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId));
      await write[op](o);
      await expectAllReadable(o, NEW);
    });

    it.each(['create', 'update'] as const)('%s: the sweep destroys the value, as if the write had taken too long', async (op) => {
      const o = await org(2);
      interrupt(async () => {
        await ds.query(`UPDATE "secret_value_purges" SET "createdAt" = now() - interval '1 hour' WHERE "organizationId" = $1`, [o.orgId]);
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
      await expect(a.vault.rotate(o.orgId, change, o.userId)).rejects.toThrow('Postgres is down');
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
    const rotated = await a.vault.rotate(o.orgId, { currentToken: second.generatedToken!, newToken: NEW }, o.userId);
    const third = await a.vault.recover(o.orgId, { shares: rotated.newShares!.slice(0, 3) }, o.userId);
    await expectAllReadable(o, third.generatedToken!);
  });

  it('a secret that cannot be decrypted stops the rotation before anything is given up, and names itself', async () => {
    const o = await org(3);
    const [bad, ...good] = [...o.values.keys()];
    await ds.query(`UPDATE "secret_refs" SET "wrappedDek" = (SELECT "wrappedDek" FROM "secret_refs" WHERE "secretRefId" = $1) WHERE "secretRefId" = $2`, [good[0], bad]);
    // Made unreadable for real: the key of the first is now that of another, encrypted with a key nobody has.
    await ds.query(`UPDATE "secret_refs" SET "wrappedDek" = $1 WHERE "secretRefId" = $2`, [await a.client.transitEncrypt(`org-kek-${o.orgId}`, Buffer.alloc(60, 7)), bad]);
    await expect(a.vault.rotate(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId)).rejects.toMatchObject({ status: 422, response: expect.objectContaining({ message: expect.stringContaining(bad) as unknown }) as unknown });
    o.values.delete(bad);
    await expectAllReadable(o, OLD);
    // A new value repairs it, and the rotation goes on where it stopped.
    await a.secrets.update(o.orgId, bad, { value: 'repaired' }, o.userId);
    o.values.set(bad, 'repaired');
    await a.vault.rotate(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
    await expectAllReadable(o, NEW);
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
        if (kind === 'sql' && when === 'before' && what.startsWith('UPDATE "organization_vault_handovers"')) throw new Error('disk full');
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
      expect(await stored(o.orgId)).toHaveLength(before - 1);
      o.values.set(id, 'newer');
      await expectAllReadable(o, OLD);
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
      freeze(() => a.vault.rotate(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId));
      await c.secrets.update(o.orgId, other, { value: 'two' }, o.userId);
      o.values.set(plain, 'one').set(other, 'two');
      await expectAllReadable(o, NEW);
    });

    describe('a renewed OAuth token', () => {
      const kept = new Map<string, string>();
      const redis = {
        set: (key: string, value: string) => Promise.resolve(void kept.set(key, value)),
        get: (key: string) => Promise.resolve(kept.get(key) ?? null),
        del: (key: string) => Promise.resolve(Number(kept.delete(key))),
      } as unknown as Redis;
      const storeOf = (pod: VaultPod) => new RotatedSecretStore(redis, pod.secrets);

      it.each(['after the value is in Vault', 'before the write starts'])('its server freezes %s, and another one renews it again', async (when) => {
        const o = await org(1);
        const [[id, t1]] = [...o.values];
        const renewAgain = async () => {
          const now = await storeOf(b).latest(o.orgId, id, await b.secrets.resolve(o.orgId, id));
          expect(now.value).toBe('T2');
          await storeOf(b).save(o.orgId, id, now.stored, 'T3', 'system');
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
        await expect(storeOf(c).save(o.orgId, id, t1, 'T2', 'system')).resolves.toBe('T3');
        await expect(b.secrets.resolve(o.orgId, id)).resolves.toBe('T3');
        await expect(storeOf(b).latest(o.orgId, id, 'T3')).resolves.toEqual({ value: 'T3', stored: 'T3' });
      });

      it('two servers store the same one', async () => {
        const o = await org(1);
        const [[id, t1]] = [...o.values];
        await storeOf(b).save(o.orgId, id, t1, 'T2', 'system');
        await expect(storeOf(c).save(o.orgId, id, t1, 'T2', 'system')).resolves.toBe('T2');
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
      await a.vault.rotate(o.orgId, { currentToken: OLD, newToken: NEW }, o.userId);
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

    it('no change of the key ends while a secret is still under the key before, whoever ends it', async () => {
      const o = await org(2);
      const { pendingKekVersion } = await a.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
      await ds.query(`UPDATE "organization_vault_handovers" SET "completedAt" = now() WHERE "organizationId" = $1`, [o.orgId]);
      await expect(finalize(o.orgId, pendingKekVersion)).rejects.toThrow(/VAULT_KEY_CHANGE_REFUSED/);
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
      await ds.query(`UPDATE "secret_refs" SET "vaultPath" = $1, "pendingKvDestroyVersion" = 2, "updatedDate" = now() - interval '10 minutes' WHERE "secretRefId" = $2`, [plainPath, secretRefId]);
      await old.sweeper.sweep();
      for (const version of [1, 2]) await expect(old.client.kvReadVersion(plainPath, version)).rejects.toThrow();
      await expectAllReadable(o, OLD);
    });
  });
});
