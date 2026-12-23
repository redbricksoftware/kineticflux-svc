import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { type SeededFixture, deleteSeededOrg, seedOrgAndFlow } from '../../../test/helpers/seedFixtures.js';
import { type PodEffect, startControl, startVaultPod, type VaultPod } from '../../../test/helpers/vaultPod.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';
import { withNewToken } from '../../../test/helpers/vaultToken.js';

/**
 * Every operation on an organization's vault is stopped at each request it sends
 * to Vault and each statement it sends to Postgres: right before it, and right
 * after it (done, but the answer is lost). It stops in two ways: the process
 * dies, or only that one request fails and the process goes on.
 *
 * Afterwards an instance that knows nothing but what is stored must be able to
 * read every secret, the caller must be able to finish with what they had
 * before, and in the end no value may be left in Vault that no secret uses.
 */
const describeVault = isVaultE2EEnabled() ? describe : describe.skip;
const OLD = 'key-crash-old-token-0123456789-abcdefghijk';
const NEW = 'key-crash-new-token-9876543210-kjihgfedcba';
const PARALLEL = 4;
/** All points take ten minutes or more, so by default every 9th is tried. Run all of them (KF_CRASH_ALL=1) after a change to the operations. */
const EVERY = process.env.KF_CRASH_ALL ? 1 : 9;
/** Two instances of svc: the one that is stopped, and one that carries on. */
type Instances = Record<'victim' | 'other', VaultPod>;

interface Org {
  orgId: string;
  userId: string;
  shares: string[];
  /** What each secret may be. More than one only while a write to it is unanswered. */
  values: Map<string, string[]>;
  /** What the caller has learned; it survives the crash. */
  learned: { token?: string; preview?: string };
}
interface Operation {
  setup?: (pod: VaultPod, o: Org) => Promise<void>;
  /** Do it, or do it again after it was stopped, with what the caller has. Leaves the token in use in `learned.token`. */
  run: (pod: VaultPod, o: Org) => Promise<void>;
  /** The secrets are written before the vault is initialized. */
  plaintext?: boolean;
  /** An unlock works without a seal when Vault does not make one: other instances then ask for the token too. */
  sealIsOptional?: boolean;
}

const status = (err: unknown): number | undefined => (err as { status?: number }).status;
async function finished(pod: VaultPod, from: number): Promise<void> {
  for (let i = 0; i < 1200; i++) {
    const end = pod.events.slice(from).find((e) => /\.(completed|failed)$/.test(e.type));
    if (end?.type.endsWith('failed') || (end?.payload.failed as number) > 0) throw new Error(`task failed: ${String(end?.payload.error)}`);
    if (end) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the task did not end');
}

const OPERATIONS: Record<string, Operation> = {
  'rotate to a generated token': {
    run: async (pod, o) => {
      o.learned.token = (await pod.vault.rotate(o.orgId, { currentToken: OLD }, o.userId)).generatedToken;
    },
  },
  'rotate to a given token': {
    run: async (pod, o) => {
      await withNewToken(pod.vault, NEW)
        .rotate(o.orgId, { currentToken: OLD }, o.userId)
        .catch((err: unknown) => {
          if (status(err) !== 422) throw err; // done already: the old token is no longer valid
        });
      o.learned.token = NEW;
    },
  },
  'preview and commit': {
    run: async (pod, o) => {
      o.learned.preview ??= (await pod.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId)).newToken;
      const from = pod.events.length;
      try {
        await pod.vault.rotateCommit(o.orgId, { currentToken: OLD, newToken: o.learned.preview }, o.userId);
        await finished(pod, from);
      } catch (err) {
        if ((err as Error).message !== 'NO_ROTATION_IN_PROGRESS') throw err;
      }
      o.learned.token = o.learned.preview;
    },
  },
  'resume with the new token only': {
    setup: async (pod, o) => {
      o.learned.preview = (await pod.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId)).newToken;
    },
    run: async (pod, o) => {
      await pod.vault.resumeRotation(o.orgId, { newToken: o.learned.preview }, o.userId).catch((err: unknown) => {
        if ((err as Error).message !== 'NO_ROTATION_IN_PROGRESS') throw err;
      });
      o.learned.token = o.learned.preview;
    },
  },
  recover: {
    run: async (pod, o) => {
      o.learned.token = (await pod.vault.recover(o.orgId, { shares: o.shares.slice(0, 2) }, o.userId)).generatedToken;
    },
  },
  'recover a locked vault': {
    setup: async (pod, o) => {
      await pod.lock.lock(o.orgId);
    },
    run: async (pod, o) => {
      o.learned.token = (await pod.vault.recover(o.orgId, { shares: o.shares.slice(1, 3) }, o.userId)).generatedToken;
    },
  },
  'unlock with the token': {
    sealIsOptional: true,
    setup: async (pod, o) => {
      await pod.lock.lock(o.orgId);
    },
    run: async (pod, o) => {
      expect(await pod.vault.verifyToken(o.orgId, { orgToken: OLD }, o.userId)).toEqual({ valid: true });
      o.learned.token = OLD;
    },
  },
  'replace the recovery shares': {
    run: async (pod, o) => {
      o.shares = (await pod.vault.addRecoveryShares(o.orgId, { orgToken: OLD, totalShares: 3, threshold: 2 }, o.userId)).shares;
      o.learned.token = OLD;
    },
  },
  'cancel a preview': {
    setup: async (pod, o) => {
      await pod.vault.rotatePreview(o.orgId, { currentToken: OLD }, o.userId);
    },
    run: async (pod, o) => {
      await pod.vault.cancelRotation(o.orgId, { currentToken: OLD }, o.userId).catch((err: unknown) => {
        if ((err as Error).message !== 'NO_ROTATION_IN_PROGRESS') throw err;
      });
      o.learned.token = OLD;
    },
  },
  migrate: {
    plaintext: true,
    run: async (pod, o) => {
      const from = pod.events.length;
      await pod.vault.migrate(o.orgId, o.userId);
      await finished(pod, from);
      o.learned.token = OLD;
    },
  },
  'give a secret a new value': {
    run: async (pod, o) => {
      const [id, values] = [...o.values][0];
      const value = 'a new value';
      if (!values.includes(value)) values.push(value);
      await pod.secrets.update(o.orgId, id, { value }, o.userId);
      o.values.set(id, [value]);
      o.learned.token = OLD;
    },
  },
  'give a plaintext secret a new value in an encrypted vault': {
    plaintext: true,
    run: async (pod, o) => OPERATIONS['give a secret a new value'].run(pod, o),
  },
  'create a secret': {
    run: async (pod, o) => {
      const name = 'created';
      try {
        const ref = await pod.secrets.create(o.orgId, { name, kind: SecretKindENUM.API_KEY, value: name }, o.userId);
        o.values.set(ref.secretRefId, [name]);
      } catch (err) {
        if (status(err) !== 409 || !/already exists|name/i.test((err as Error).message)) throw err; // the first try had made it
        const ref = await pod.ds.getRepository(SecretRef).findOneByOrFail({ organizationId: o.orgId, name });
        o.values.set(ref.secretRefId, [name]);
      }
      o.learned.token = OLD;
    },
  },
  'delete a secret': {
    run: async (pod, o) => {
      const id = [...o.values.keys()][0];
      const values = o.values.get(id)!;
      if (!values.includes('')) values.push(''); // '' stands for: gone
      await pod.secrets.softDelete(o.orgId, id, o.userId).catch((err: unknown) => {
        if (status(err) !== 404) throw err;
      });
      o.values.delete(id);
      o.learned.token = OLD;
    },
  },
};

describeVault('an operation on the vault is stopped at every step', () => {
  let ds: DataSource;
  let helper: VaultPod;
  const instances: Instances[] = [];
  const fixtures: SeededFixture[] = [];

  beforeAll(async () => {
    helper = await startVaultPod();
    for (let i = 0; i < PARALLEL; i++) instances.push({ victim: await startVaultPod(), other: await startVaultPod() });
    ds = await startControl();
  });
  afterAll(async () => {
    for (const f of fixtures) {
      for (const table of ['secret_access_logs', 'org_vault_recovery_shares', 'organization_vaults', 'secret_value_purges']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [f.org.organizationId]);
      await deleteSeededOrg(ds, f.org.organizationId);
    }
    await Promise.all([helper, ...instances.flatMap((i) => Object.values(i))].map((pod) => pod.close()));
    await ds.destroy();
  });

  async function org(op: Operation): Promise<Org> {
    const f = await seedOrgAndFlow(ds);
    fixtures.push(f);
    const o: Org = { orgId: f.org.organizationId, userId: f.seedUserId, shares: [], values: new Map(), learned: {} };
    const init = async () => {
      o.shares = (await withNewToken(helper.vault, OLD).initialize(o.orgId, { recovery: { totalShares: 3, threshold: 2 } }, o.userId)).recoveryShares!;
    };
    if (!op.plaintext) await init();
    for (let i = 0; i < 3; i++) {
      const value = `value-${i}-${randomUUID()}`;
      const ref = await helper.secrets.create(o.orgId, { name: `s${i}`, kind: SecretKindENUM.API_KEY, value }, o.userId);
      o.values.set(ref.secretRefId, [value]);
    }
    if (op.plaintext) await init();
    await op.setup?.(helper, o);
    return o;
  }

  async function read(pod: VaultPod, o: Org): Promise<void> {
    for (const [id, allowed] of o.values) {
      const value = await pod.secrets.resolve(o.orgId, id).catch((err: unknown) => {
        if (status(err) === 404 && allowed.includes('')) return '';
        throw err;
      });
      expect(allowed).toContain(value);
    }
  }

  async function storedPaths(orgId: string): Promise<string[]> {
    const res = await fetch(`${process.env.VAULT_ADDR}/v1/secret/metadata/orgs/${orgId}?list=true`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } });
    if (res.status === 404) return [];
    const body = (await res.json()) as { data: { keys: string[] } };
    return body.data.keys.map((k) => `orgs/${orgId}/${k}`).sort();
  }

  /** Stop `op` at its `k`th point. False when it has fewer. */
  async function stopAt({ victim, other }: Instances, op: Operation, k: number, how: 'dies' | 'fails'): Promise<{ at?: PodEffect; when?: string }> {
    const o = await org(op);
    let n = 0;
    let at: PodEffect | undefined;
    let point: string | undefined;
    victim.setHook((effect, when) => {
      if (at && how === 'dies') throw new Error('the process is dead');
      if (n++ === k) {
        at = effect;
        point = when;
        throw new Error('stopped here');
      }
    });
    try {
      const locked = (await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: o.orgId })).status === OrgVaultStatusENUM.LOCKED;
      await op.run(victim, o).catch(() => undefined);
      if (how === 'dies') await victim.restart(ds);
      other.forget();
      victim.setHook(undefined);
      // Seen by an instance that has nothing in memory, and by the one that failed.
      const lockedNow = (await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: o.orgId })).status === OrgVaultStatusENUM.LOCKED;
      if (lockedNow) expect(locked).toBe(true);
      else {
        await read(other, o).catch((err: unknown) => {
          if (!op.sealIsOptional || !(err as Error).message.startsWith('VAULT_LOCKED')) throw err;
        });
        if (how === 'fails') await read(victim, o);
      }

      // The caller tries again. The lock of a dead process goes with its database session, shortly after.
      for (let i = 0; ; i++) {
        try {
          await op.run(other, o);
          break;
        } catch (err) {
          if (i === 40 || status(err) !== 409 || (err as Error).message !== 'ROTATION_IN_PROGRESS') throw err;
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      await read(other, o);
      if (how === 'fails') await read(victim, o);

      // The token the caller has is the one in use, and it opens everything.
      await ds.query(`UPDATE "organization_vaults" SET "sealedKDerived" = NULL, "sealedKekVersion" = NULL WHERE "organizationId" = $1`, [o.orgId]);
      victim.forget();
      other.forget();
      expect(await other.vault.verifyToken(o.orgId, { orgToken: o.learned.token! }, o.userId)).toEqual({ valid: true });
      await read(other, o);

      // Nothing is left behind.
      await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1`, [o.orgId]);
      await ds.query(`UPDATE "organization_vault_handovers" SET "completedAt" = now() - interval '1 hour' WHERE "organizationId" = $1 AND "completedAt" IS NOT NULL`, [o.orgId]);
      await other.sweeper.sweep();
      // A sweep is for every organization, so the one of an operation that is tested at the same
      // time may be destroying an entry of ours. This one leaves that out: wait until it is done.
      for (let i = 0; i < 200; i++) {
        const listed: unknown[] = await ds.query(`SELECT 1 FROM "secret_value_purges" WHERE "organizationId" = $1`, [o.orgId]);
        if (listed.length === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const refs = await ds.getRepository(SecretRef).findBy({ organizationId: o.orgId });
      expect(await storedPaths(o.orgId)).toEqual(refs.map((r) => r.vaultPath).sort());
      expect(refs.map((r) => r.secretRefId).sort()).toEqual([...o.values.keys()].sort());
      const vault = await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: o.orgId });
      expect(vault.pendingKekVersion ?? undefined).toBeUndefined();
      expect(await ds.query(`SELECT 1 FROM "organization_vault_handovers" WHERE "organizationId" = $1`, [o.orgId])).toEqual([]);
      await read(other, o);
      return { at, when: point };
    } catch (err) {
      // A task counts the secrets that it could not do; why is in the audit log.
      const reasons = await ds.query<{ errorReason: string }[]>(`SELECT DISTINCT "errorReason" FROM "secret_access_logs" WHERE "organizationId" = $1 AND "succeeded" = false`, [o.orgId]);
      throw new Error(`${how} ${point} [${at?.kind} ${at?.what.slice(0, 160)}] (point ${k}): ${(err as Error).message} (${reasons.map((r) => r.errorReason).join('; ')})`, { cause: err });
    } finally {
      victim.setHook(undefined);
      victim.forget();
      other.forget();
    }
  }

  describe.each(['dies', 'fails'] as const)('the process %s', (how) => {
    it.each(Object.keys(OPERATIONS))(
      '%s',
      async (name) => {
        const failures: string[] = [];
        let points = 0;
        let next = 0;
        let end = false;
        await Promise.all(
          instances.map(async (pair) => {
            while (!end) {
              const k = EVERY * next++ + (EVERY - 1);
              try {
                if (!(await stopAt(pair, OPERATIONS[name], k, how)).at) end = true;
                else points++;
              } catch (err) {
                failures.push((err as Error).message);
                if (k > 2000 || failures.length > 15) end = true;
              }
            }
          }),
        );
        expect(failures).toEqual([]);
        expect(points * EVERY).toBeGreaterThan(8);
        if (process.env.KF_CRASH_POINTS) process.stderr.write(`CRASHPOINTS ${how} | ${name} | ${points}\n`);
      },
      600_000,
    );
  });
});
