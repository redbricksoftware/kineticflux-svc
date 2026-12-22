import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, OrgVaultStatusENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { AppModule } from '../../app.module.js';
import { RedisFanoutBus } from '../../shared/eventing/redisFanoutBus.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../../../test/helpers/seedFixtures.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';
import { OrgVaultService } from './orgVault.service.js';
import { VaultLockService } from './vaultLock.service.js';
import { readingForRun } from '../vaultRunContext.js';

/**
 * svc-077-04 / svc-074-01, ruling D14, on real Postgres, Redis and Vault with
 * TWO svc instances. After a lock:
 *   - new runs, tests, previews and new sessions are refused on every instance;
 *   - a run that was already RUNNING keeps its secrets, on every instance,
 *     until it ends;
 *   - only the org token or the recovery shares restore service.
 * Postgres is the authority, so none of this depends on Redis.
 */
const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

interface Pod {
  app: INestApplication;
  module: TestingModule;
  vault: OrgVaultService;
  secrets: SecretRefService;
  keys: KDerivedCacheService;
  lock: VaultLockService;
  enqueue: RunsEnqueueService;
}

async function bootPod(): Promise<Pod> {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  await app.init();
  return { app, module, vault: module.get(OrgVaultService), secrets: module.get(SecretRefService), keys: module.get(KDerivedCacheService), lock: module.get(VaultLockService), enqueue: module.get(RunsEnqueueService) };
}

async function eventually(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
}

describeVault('vault lock across svc instances (D14)', () => {
  let a: Pod;
  let b: Pod;
  let ds: DataSource;
  const fixtures: SeededFixture[] = [];
  const TOKEN = 'vault-lock-int-spec-org-token-0123456789abcdef';
  const LOCKED = { message: expect.stringContaining('VAULT_LOCKED') as unknown };

  beforeAll(async () => {
    a = await bootPod();
    b = await bootPod();
    ds = a.module.get(DataSource);
  }, 120_000);

  afterAll(async () => {
    for (const f of fixtures) {
      const organizationId = f.org.organizationId;
      for (const e of [SecretAccessLog, OrgVaultRecoveryShare, OrganizationVault, FlowRun]) await ds.getRepository(e).delete({ organizationId });
      await deleteSeededOrg(ds, organizationId);
    }
    await b.app.close();
    await a.app.close();
  });
  afterEach(() => jest.restoreAllMocks());

  async function seedRun(f: SeededFixture, status = RunStatusENUM.RUNNING): Promise<string> {
    const repo = ds.getRepository(FlowRun);
    const run = await repo.save(
      repo.create({
        organizationId: f.org.organizationId,
        flowId: f.flow.flowId,
        actorUserId: f.seedUserId,
        status,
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

  /** An org with an ACTIVE vault, one encrypted and one legacy plaintext secret, and both instances warm. */
  async function warmOrg(recovery?: { totalShares: number; threshold: number }) {
    const f = await seedOrgAndFlow(ds);
    fixtures.push(f);
    const orgId = f.org.organizationId;
    const before = await a.secrets.create(orgId, { name: `phase1-${randomUUID()}`, kind: SecretKindENUM.API_KEY, value: 'legacy' }, f.seedUserId);
    const init = await a.vault.initialize(orgId, { orgToken: TOKEN, recovery }, f.seedUserId);
    const ref = await a.secrets.create(orgId, { name: `phase2-${randomUUID()}`, kind: SecretKindENUM.API_KEY, value: 'encrypted' }, f.seedUserId);
    const ids = [ref.secretRefId, before.secretRefId];
    const running = await seedRun(f);
    for (const pod of [a, b]) {
      // Fills both caches: the key, and the plaintext.
      const { secrets } = await pod.vault.resolveSecretsForRun(running, ids, {});
      expect(Object.values(secrets).sort()).toEqual(['encrypted', 'legacy']);
    }
    return { f, orgId, userId: f.seedUserId, ids, running, shares: init.recoveryShares };
  }

  for (const kind of ['org admin', 'platform admin'] as const) {
    const lockIt = (orgId: string, userId: string) => (kind === 'org admin' ? a.vault.lock(orgId, userId) : a.vault.adminLock(orgId, userId));

    it(`${kind} lock: refuses new runs and every read outside a run at once, on the other warm instance too`, async () => {
      const { f, orgId, userId, ids } = await warmOrg();
      await lockIt(orgId, userId);
      const fresh = await seedRun(f);
      for (const pod of [a, b]) {
        await expect(pod.vault.resolveSecretsForRun(fresh, ids, {})).rejects.toMatchObject(LOCKED);
        for (const id of ids) {
          await expect(pod.secrets.resolve(orgId, id, 'test-connection')).rejects.toMatchObject(LOCKED);
          await expect(readingForRun(fresh, () => pod.secrets.resolve(orgId, id))).rejects.toMatchObject(LOCKED);
        }
        expect(pod.keys.getForKekVersion(orgId, 1)).toBeUndefined();
      }
      const row = await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: orgId });
      expect(row).toMatchObject({ status: OrgVaultStatusENUM.LOCKED, sealedKDerived: null, sealedKekVersion: null });
    });

    it(`${kind} lock: a run in progress keeps its secrets on every instance until it ends`, async () => {
      const { f, orgId, userId, ids, running } = await warmOrg();
      const queued = await seedRun(f, RunStatusENUM.QUEUED);
      await lockIt(orgId, userId);
      for (const pod of [a, b]) {
        const { secrets } = await pod.vault.resolveSecretsForRun(running, ids, {});
        expect(secrets).toEqual({ [ids[0]]: 'encrypted', [ids[1]]: 'legacy' });
        await expect(readingForRun(running, () => pod.secrets.resolve(orgId, ids[0]))).resolves.toBe('encrypted');
        // The key it used is not left behind for anybody else.
        expect(pod.keys.getForKekVersion(orgId, 1)).toBeUndefined();
        await expect(pod.secrets.resolve(orgId, ids[0])).rejects.toMatchObject(LOCKED);
      }
      // Queued at the time of the lock is not "in progress".
      await ds.getRepository(FlowRun).update({ flowRunId: queued, organizationId: orgId }, { status: RunStatusENUM.RUNNING });
      await expect(b.vault.resolveSecretsForRun(queued, ids, {})).rejects.toMatchObject(LOCKED);
      // A second lock does not let more runs in.
      await lockIt(orgId, userId);
      await expect(b.vault.resolveSecretsForRun(queued, ids, {})).rejects.toMatchObject(LOCKED);

      await ds.getRepository(FlowRun).update({ flowRunId: running, organizationId: orgId }, { status: RunStatusENUM.SUCCEEDED });
      await expect(readingForRun(running, () => b.secrets.resolve(orgId, ids[0]))).rejects.toMatchObject(LOCKED);
      await b.lock.sweep();
      expect(await ds.query(`SELECT 1 FROM "organization_vault_run_grants" WHERE "organizationId" = $1`, [orgId])).toEqual([]);
    });
  }

  it("does not let a run of another organization use this organization's grant", async () => {
    const one = await warmOrg();
    const two = await warmOrg();
    await a.vault.lock(one.orgId, one.userId);
    await a.vault.lock(two.orgId, two.userId);
    await expect(readingForRun(two.running, () => a.secrets.resolve(one.orgId, one.ids[0]))).rejects.toMatchObject(LOCKED);
  });

  it('refuses everywhere, and clears the other instance, when the Redis message is lost', async () => {
    const { f, orgId, userId, ids } = await warmOrg();
    jest.spyOn(a.module.get(RedisFanoutBus), 'publish').mockResolvedValue(undefined);
    await a.vault.lock(orgId, userId);
    const fresh = await seedRun(f);
    expect(b.keys.getForKekVersion(orgId, 1)).toBeDefined(); // nobody told it
    await expect(b.vault.resolveSecretsForRun(fresh, ids, {})).rejects.toMatchObject(LOCKED);
    expect(b.keys.getForKekVersion(orgId, 1)).toBeUndefined();

    const idle = await warmOrg();
    await a.vault.lock(idle.orgId, idle.userId);
    expect(b.keys.getForKekVersion(idle.orgId, 1)).toBeDefined();
    await b.lock.sweep();
    expect(b.keys.getForKekVersion(idle.orgId, 1)).toBeUndefined();
  });

  it('clears the key on an idle instance through Redis', async () => {
    const { orgId, userId } = await warmOrg();
    expect(b.keys.getForKekVersion(orgId, 1)).toBeDefined();
    await a.vault.lock(orgId, userId);
    await eventually(() => b.keys.getForKekVersion(orgId, 1) === undefined);
  });

  it('fails closed when the vault row cannot be read', async () => {
    const { ids, running } = await warmOrg();
    const svc = b.vault as unknown as { orgVaultWrite: { findOne: () => Promise<unknown> } };
    jest.spyOn(svc.orgVaultWrite, 'findOne').mockRejectedValue(new Error('primary down'));
    await expect(b.vault.resolveSecretsForRun(running, ids, {})).rejects.toThrow('primary down');
  });

  it('lets a run in progress store a refreshed credential, which is readable after the unlock', async () => {
    const { orgId, userId, ids, running } = await warmOrg();
    await a.vault.lock(orgId, userId);
    await readingForRun(running, () => b.secrets.update(orgId, ids[0], { value: 'rotated' }, userId));
    await expect(b.secrets.update(orgId, ids[0], { value: 'nope' }, userId)).rejects.toMatchObject(LOCKED);
    await expect(readingForRun(running, () => a.secrets.resolve(orgId, ids[0]))).resolves.toBe('rotated');
    expect(await a.vault.verifyToken(orgId, { orgToken: TOKEN }, userId)).toEqual({ valid: true });
    await expect(a.secrets.resolve(orgId, ids[0])).resolves.toBe('rotated');
  });

  it('only the org token restores service, on every instance', async () => {
    const { f, orgId, userId, ids } = await warmOrg();
    await a.vault.lock(orgId, userId);
    expect(await b.vault.verifyToken(orgId, { orgToken: `${TOKEN}-wrong` }, userId)).toEqual({ valid: false });
    await expect(b.secrets.resolve(orgId, ids[0])).rejects.toMatchObject(LOCKED);
    expect(await b.vault.verifyToken(orgId, { orgToken: TOKEN }, userId)).toEqual({ valid: true });
    const fresh = await seedRun(f);
    for (const pod of [a, b]) {
      const { secrets } = await pod.vault.resolveSecretsForRun(fresh, ids, {});
      expect(secrets[ids[0]]).toBe('encrypted');
    }
    expect(await ds.query(`SELECT 1 FROM "organization_vault_run_grants" WHERE "organizationId" = $1`, [orgId])).toEqual([]);
  });

  it('the recovery shares restore service after a lock', async () => {
    const { orgId, userId, ids, shares } = await warmOrg({ totalShares: 3, threshold: 2 });
    await a.vault.lock(orgId, userId);
    await b.vault.recover(orgId, { shares: shares!.slice(0, 2) }, userId);
    const row = await ds.getRepository(OrganizationVault).findOneByOrFail({ organizationId: orgId });
    expect(row.status).toBe(OrgVaultStatusENUM.ACTIVE);
    for (const pod of [a, b]) await expect(pod.secrets.resolve(orgId, ids[0])).resolves.toBe('encrypted');
  });

  it('refuses to create a run that needs a secret, however it is started, and still creates one that does not', async () => {
    const { f, orgId, userId, ids } = await warmOrg();
    const needy = { nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { apiKey: ids[0] } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const plain = { ...needy, nodes: [{ ...needy.nodes[0], data: { url: 'https://example.com', id: randomUUID() } }] };
    const start = (graph: object) =>
      ds.transaction((em) => b.enqueue.kickoffWithinTransaction(em, { organizationId: orgId, flowId: f.flow.flowId, triggeredBy: RunTriggerENUM.API, priorityTier: RunPriorityTierENUM.DEFAULT, maxRetries: 0, flowSnapshot: graph }));
    await expect(start(needy)).resolves.toBeDefined();
    await a.vault.lock(orgId, userId);
    await expect(start(needy)).rejects.toMatchObject({ status: 409, response: { code: 'VAULT_LOCKED' } });
    await expect(start(plain)).resolves.toBeDefined();
  });

  it('a key write that was under way when the lock landed does not bring the seal back', async () => {
    const { orgId, userId } = await warmOrg();
    const vaults = ds.getRepository(OrganizationVault);
    const before = await vaults.findOneByOrFail({ organizationId: orgId });
    const key = Buffer.from(a.keys.getForKekVersion(orgId, 1)!);
    await a.vault.lock(orgId, userId);

    await b.module.get(OrgVaultUnsealService).sealOpportunistically(orgId, key, 1, { ...before, sealedKDerived: undefined });
    expect(await vaults.findOneByOrFail({ organizationId: orgId })).toMatchObject({ status: OrgVaultStatusENUM.LOCKED, sealedKDerived: null });

    // The end of a rotation: the new version is recorded, its seal is not.
    b.keys.setCurrent(orgId, { kDerived: key, kekVersion: 1, populatedAt: new Date(), populatedBy: 'rotate' });
    const rotation = b.vault as unknown as { finalizeRotation: (orgId: string, vault: OrganizationVault, version: number) => Promise<Date> };
    await rotation.finalizeRotation(orgId, { ...before, sealedKDerived: undefined, pendingCanaryCiphertext: before.canaryCiphertext }, 1);
    expect(await vaults.findOneByOrFail({ organizationId: orgId })).toMatchObject({ status: OrgVaultStatusENUM.LOCKED, sealedKDerived: null, rotatedAt: expect.any(Date) as unknown });
  });

  it('says so when there is no vault to lock', async () => {
    const f = await seedOrgAndFlow(ds);
    fixtures.push(f);
    await expect(a.vault.lock(f.org.organizationId, f.seedUserId)).rejects.toMatchObject({ status: 404 });
  });
});
