import { randomUUID } from 'node:crypto';
import { combine } from 'shamir-secret-sharing';
import { DataSource } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { type SeededFixture, deleteSeededOrg, seedOrgAndFlow } from '../../../test/helpers/seedFixtures.js';
import { startControl, startVaultPod, type VaultPod } from '../../../test/helpers/vaultPod.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';
import { verifyCanary } from '../utils/canary.util.js';
import { deriveKDerived } from '../utils/hkdf.util.js';

/**
 * Random histories on three instances of svc, checked against a model.
 *
 * Every step runs one to three random operations at the same time, each on its
 * own instance. Any of them may be hit by a fault: one request to Vault or
 * Postgres fails, before or after it was done, or the process dies there.
 *
 * After every step, from nothing but the database, Vault and what the callers
 * have been told: some token they know unlocks the vault, or the documented way
 * to get a lost answer again gives one, and with it every secret reads as one of
 * the values it may have.
 *
 * KF_HISTORY_SEEDS=5,6 runs these seeds, KF_HISTORY_COUNT=100 that many.
 */
const describeVault = isVaultE2EEnabled() ? describe : describe.skip;
const GONE = '';
const STEPS = 14;
const seeds = process.env.KF_HISTORY_SEEDS ? process.env.KF_HISTORY_SEEDS.split(',').map(Number) : Array.from({ length: Number(process.env.KF_HISTORY_COUNT ?? 6) }, (_, i) => i + 1);

function random(seed: number): () => number {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Injected extends Error {}
const statusOf = (err: unknown): number | undefined => (err as { status?: number }).status;

interface Model {
  orgId: string;
  userId: string;
  tokens: Set<string>;
  shares: string[][];
  /** What a secret may be. More than one while a write to it is unanswered. */
  values: Map<string, Set<string>>;
  names: number;
}

describeVault('random histories of an organization vault', () => {
  let ds: DataSource;
  /** With the rotation lock, and without: it only spares callers a conflict, so nothing may be lost when it is. */
  let instances: Record<'locked' | 'unlocked', VaultPod[]>;
  let judge: VaultPod;
  const fixtures: SeededFixture[] = [];

  beforeAll(async () => {
    ds = await startControl();
    judge = await startVaultPod();
    instances = {
      locked: [await startVaultPod(), await startVaultPod(), await startVaultPod()],
      unlocked: [await startVaultPod({ withoutLock: true }), await startVaultPod({ withoutLock: true }), await startVaultPod({ withoutLock: true })],
    };
  });
  afterAll(async () => {
    for (const f of fixtures) {
      for (const table of ['secret_access_logs', 'org_vault_recovery_shares', 'organization_vaults', 'secret_value_purges']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [f.org.organizationId]);
      await deleteSeededOrg(ds, f.org.organizationId);
    }
    await Promise.all([judge, ...instances.locked, ...instances.unlocked].map((p) => p.close()));
    await ds.destroy();
  });

  const row = (m: Model) => ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: m.orgId });
  const opens = (vault: OrganizationVault, canary: string | null | undefined, token: string) => canary != null && verifyCanary(canary, vault.canaryExpected, deriveKDerived(token, vault.organizationId));
  const tokenFor = (m: Model, vault: OrganizationVault, canary: string | null | undefined) => [...m.tokens].find((t) => opens(vault, canary, t));
  async function sharesFor(m: Model, vault: OrganizationVault, canary: string | null | undefined): Promise<string[] | undefined> {
    for (const set of m.shares) {
      const key = Buffer.from(await combine(set.slice(0, 2).map((s) => new Uint8Array(Buffer.from(s, 'base64')))));
      if (canary != null && verifyCanary(canary, vault.canaryExpected, key)) return set;
    }
    return undefined;
  }

  async function taskEnd(pod: VaultPod, from: number): Promise<void> {
    for (let i = 0; i < 3000; i++) {
      const end = pod.events.slice(from).find((e) => /\.(completed|failed)$/.test(e.type));
      if (end) {
        // The lock is released right after the event.
        await new Promise((r) => setTimeout(r, 20));
        if (end.type.endsWith('failed') && !/dead|stopped|VAULT_LOCKED_DURING|ROTATION_IN_PROGRESS|not ACTIVE/.test(String(end.payload.error))) throw new Error(`task failed: ${String(end.payload.error)}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('a background task did not end');
  }

  type Op = (pod: VaultPod, m: Model, rnd: () => number) => Promise<void>;
  const newToken = (m: Model, rnd: () => number): string | undefined => {
    if (rnd() < 0.5) return undefined;
    const token = `given-token-${randomUUID()}-${randomUUID()}`;
    m.tokens.add(token);
    return token;
  };
  const learn = (m: Model, r: { generatedToken?: string; newShares?: string[] }) => {
    if (r.generatedToken) m.tokens.add(r.generatedToken);
    if (r.newShares) m.shares.unshift(r.newShares);
  };
  const pick = <T>(rnd: () => number, all: T[]): T => all[Math.floor(rnd() * all.length)];
  const current = async (m: Model): Promise<string> => {
    const vault = await row(m);
    return tokenFor(m, vault, vault.canaryCiphertext) ?? [...m.tokens][0];
  };

  const OPS: Record<string, Op> = {
    rotate: async (pod, m, rnd) => learn(m, await pod.vault.rotate(m.orgId, { currentToken: await current(m), newToken: newToken(m, rnd) }, m.userId)),
    preview: async (pod, m, rnd) => {
      const p = await pod.vault.rotatePreview(m.orgId, { currentToken: await current(m), newToken: newToken(m, rnd) }, m.userId);
      learn(m, { generatedToken: p.newToken, newShares: p.newShares.length ? p.newShares : undefined });
    },
    commit: async (pod, m) => {
      const vault = await row(m);
      const token = tokenFor(m, vault, vault.pendingCanaryCiphertext);
      if (!token) return;
      const from = pod.events.length;
      await pod.vault.rotateCommit(m.orgId, { currentToken: await current(m), newToken: token }, m.userId);
      await taskEnd(pod, from);
    },
    resume: async (pod, m, rnd) => {
      const vault = await row(m);
      const token = tokenFor(m, vault, vault.pendingCanaryCiphertext);
      const now = await current(m);
      const dto = token === undefined || rnd() < 0.3 ? { currentToken: now } : rnd() < 0.5 ? { newToken: token } : { currentToken: now, newToken: token };
      learn(m, await pod.vault.resumeRotation(m.orgId, dto, m.userId));
    },
    cancel: async (pod, m) => {
      await pod.vault.cancelRotation(m.orgId, { currentToken: await current(m) }, m.userId);
    },
    recover: async (pod, m, rnd) => {
      const vault = await row(m);
      const set = (rnd() < 0.5 ? await sharesFor(m, vault, vault.pendingCanaryCiphertext) : undefined) ?? (await sharesFor(m, vault, vault.canaryCiphertext));
      if (!set) return;
      learn(m, await pod.vault.recover(m.orgId, { shares: set.slice(1, 3), newToken: newToken(m, rnd) }, m.userId));
    },
    addShares: async (pod, m) => {
      m.shares.unshift((await pod.vault.addRecoveryShares(m.orgId, { orgToken: await current(m), totalShares: 3, threshold: 2 }, m.userId)).shares);
    },
    verify: async (pod, m) => {
      await pod.vault.verifyToken(m.orgId, { orgToken: await current(m) }, m.userId);
    },
    lock: async (pod, m) => {
      await pod.vault.lock(m.orgId, m.userId);
    },
    migrate: async (pod, m) => {
      const from = pod.events.length;
      await pod.vault.migrate(m.orgId, m.userId);
      await taskEnd(pod, from);
    },
    create: async (pod, m) => {
      const name = `n${m.names++}`;
      await pod.secrets.create(m.orgId, { name, kind: SecretKindENUM.API_KEY, value: `created-${name}` }, m.userId);
    },
    update: async (pod, m, rnd) => {
      if (m.values.size === 0) return;
      const [id, values] = pick(rnd, [...m.values]);
      const value = `updated-${randomUUID()}`;
      values.add(value);
      await pod.secrets.update(m.orgId, id, { value, ...(rnd() < 0.3 ? { name: `r${m.names++}` } : {}) }, m.userId);
    },
    rename: async (pod, m, rnd) => {
      if (m.values.size > 0) await pod.secrets.update(m.orgId, pick(rnd, [...m.values.keys()]), { name: `r${m.names++}` }, m.userId);
    },
    delete: async (pod, m, rnd) => {
      if (m.values.size < 3) return;
      const [id, values] = pick(rnd, [...m.values]);
      values.add(GONE);
      await pod.secrets.softDelete(m.orgId, id, m.userId);
    },
    read: async (pod, m, rnd) => {
      for (let i = 0; i < 6 && m.values.size > 0; i++) {
        const [id, values] = pick(rnd, [...m.values]);
        const value = await pod.secrets.resolve(m.orgId, id).catch((err: unknown) => {
          if (statusOf(err) === 404) return GONE;
          throw err;
        });
        if (!values.has(value)) throw new Error(`WRONG VALUE read for ${id}: got ${value.slice(0, 30)}, may be ${[...values].join(' | ')}`);
      }
    },
    sweep: async (pod) => {
      await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour'`);
      await ds.query(`UPDATE "organization_vault_kek_retirements" SET "destroyAfter" = now() - interval '1 hour'`);
      await pod.sweeper.sweep();
    },
    destroyOldData: async (pod, m) => {
      await pod.vault.destroyOldData(m.orgId, m.userId);
    },
  };
  const names = Object.keys(OPS);
  // More of what changes keys and values.
  const weighted = [...names, 'rotate', 'preview', 'commit', 'resume', 'recover', 'update', 'update', 'read', 'read', 'create'];

  async function check(m: Model): Promise<void> {
    const vault = await row(m);
    judge.forget();
    // Without the seal, so that the token really is what opens it.
    await ds.query(`UPDATE "organization_vaults" SET "sealedKDerived" = NULL, "sealedKekVersion" = NULL WHERE "organizationId" = $1`, [m.orgId]);
    let token = tokenFor(m, vault, vault.canaryCiphertext);
    if (!token) {
      // The answer was lost: the caller asks again with what they had before.
      if (vault.status === OrgVaultStatusENUM.LOCKED) throw new Error('locked, and nobody knows the token');
      for (const old of m.tokens) {
        const again = await judge.vault.rotate(m.orgId, { currentToken: old }, m.userId).catch((err: unknown) => {
          if (statusOf(err) === 422) return undefined;
          throw err;
        });
        judge.forget();
        if (again?.generatedToken) {
          learn(m, again);
          token = again.generatedToken;
          break;
        }
      }
      if (!token) throw new Error('nobody knows a token, and it cannot be got again');
    }
    if (!(await judge.vault.verifyToken(m.orgId, { orgToken: token }, m.userId)).valid) throw new Error('the token does not verify');
    const refs = new Map((await ds.getRepository(SecretRef).findBy({ organizationId: m.orgId, isActive: true })).map((r) => [r.secretRefId, r]));
    for (const [id, r] of refs) if (!m.values.has(id)) m.values.set(id, new Set([`created-${r.name}`]));
    for (const [id, values] of m.values) {
      const value = refs.has(id) ? await judge.secrets.resolve(m.orgId, id) : GONE;
      if (!values.has(value)) throw new Error(`secret ${id} reads ${value.slice(0, 40)}, may be ${[...values].map((v) => v || 'gone').join(' | ')}`);
      if (value === GONE) m.values.delete(id);
      else m.values.set(id, new Set([value]));
    }
  }

  async function history(seed: number, pods: VaultPod[]): Promise<void> {
    const rnd = random(seed);
    const f = await seedOrgAndFlow(ds);
    fixtures.push(f);
    const first = `first-token-${randomUUID()}-${randomUUID()}`;
    const m: Model = { orgId: f.org.organizationId, userId: f.seedUserId, tokens: new Set([first]), shares: [], values: new Map(), names: 0 };
    const add = async () => {
      const name = `n${m.names++}`;
      const ref = await pods[0].secrets.create(m.orgId, { name, kind: SecretKindENUM.API_KEY, value: `created-${name}` }, m.userId);
      m.values.set(ref.secretRefId, new Set([`created-${name}`]));
    };
    for (let i = 0; i < 2; i++) await add();
    m.shares.push((await pods[0].vault.initialize(m.orgId, { orgToken: first, recovery: { totalShares: 3, threshold: 2 } }, m.userId)).recoveryShares!);
    for (let i = 0; i < 3; i++) await add();

    const log: string[] = [];
    try {
      for (let step = 0; step < STEPS; step++) {
        const running = 1 + Math.floor(rnd() * 3);
        const results = await Promise.all(
          Array.from({ length: running }, async (_, i) => {
            const pod = pods[i];
            const name = pick(rnd, weighted);
            const own = random(Math.floor(rnd() * 1e9));
            const fault = rnd() < 0.4 ? { at: Math.floor(rnd() * 70), dies: rnd() < 0.5 } : undefined;
            let n = 0;
            let hit = '';
            if (fault) {
              pod.setHook((effect, when) => {
                if (hit && fault.dies) throw new Injected('the process is dead');
                if (n++ === fault.at) {
                  hit = `${fault.dies ? 'dies' : 'fails'} ${when} ${effect.what.slice(0, 60)}`;
                  throw new Injected('stopped here');
                }
              });
            }
            let outcome = 'ok';
            try {
              await OPS[name](pod, m, own);
            } catch (err) {
              outcome = `${statusOf(err) ?? ''} ${(err as Error).message}`.trim();
              if (!hit && ![400, 404, 409, 422, 423, 503].includes(statusOf(err) ?? 0)) throw new Error(`${name}: ${outcome}`, { cause: err });
            }
            return { pod, died: hit !== '' && fault!.dies, text: `${name}${hit ? ` [${hit}]` : ''} -> ${outcome.slice(0, 90)}` };
          }).map((p) => p.catch((err: unknown) => ({ pod: undefined, died: false, text: 'BAD', err: err as Error }))),
        );
        log.push(`${step}: ${results.map((r) => r.text).join('  ||  ')}`);
        for (const r of results) if (r.died) await r.pod!.restart(ds);
        pods.forEach((p) => p.setHook(undefined));
        const bad = results.find((r) => 'err' in r) as { err: Error } | undefined;
        if (bad) throw bad.err;
        if (rnd() < 0.2) pods.forEach((p) => p.forget());
        await check(m);
      }
      // In the end the last holder of the token can always finish and rotate, and no value is left over.
      const vault = await row(m);
      learn(m, await judge.vault.rotate(m.orgId, { currentToken: tokenFor(m, vault, vault.canaryCiphertext)! }, m.userId));
      await check(m);
      await ds.query(`UPDATE "secret_value_purges" SET "destroyAfter" = now() - interval '1 hour' WHERE "organizationId" = $1`, [m.orgId]);
      await judge.sweeper.sweep();
      await check(m);
      const res = await fetch(`${process.env.VAULT_ADDR}/v1/secret/metadata/orgs/${m.orgId}?list=true`, { headers: { 'X-Vault-Token': process.env.VAULT_TOKEN! } });
      const stored = ((await res.json()) as { data: { keys: string[] } }).data.keys.map((k) => `orgs/${m.orgId}/${k}`).sort();
      expect(stored).toEqual((await ds.getRepository(SecretRef).findBy({ organizationId: m.orgId })).map((r) => r.vaultPath).sort());
      if (process.env.KF_HISTORY_LOG) process.stdout.write(log.map((l) => `HISTORY ${seed} ${l}\n`).join(''));
    } catch (err) {
      pods.forEach((p) => p.setHook(undefined));
      throw new Error(`seed ${seed}: ${(err as Error).message}\n${log.join('\n')}`, { cause: err });
    }
  }

  it.each(seeds.flatMap((seed) => [['locked', seed] as const, ['unlocked', seed] as const]))(
    'rotation lock: %s, seed %i',
    async (lock, seed) => {
      await history(seed, instances[lock]);
    },
    120_000,
  );
});
