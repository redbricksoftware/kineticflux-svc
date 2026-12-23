import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, OrgVaultStatusENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { AppModule } from '../../app.module.js';
import { OrgVaultService } from './orgVault.service.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { VaultUnlockAttemptTrackerService } from './vaultUnlockAttemptTracker.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../../../test/helpers/seedFixtures.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';
import { withNewToken } from '../../../test/helpers/vaultToken.js';

/**
 * RES-X-4 (K_derived sealed persistence) — real-Postgres + real-Vault int
 * coverage for `OrgVaultUnsealService`, per spec §6's required test list:
 * docs/superpowers/specs/2026-08-18-kderived-sealed-persistence-design.md
 *
 *   1. Cold cache + valid blob ⇒ resolve succeeds with EXACTLY ONE
 *      transitDecryptServiceToken against org-unseal-* (negative control on
 *      single-flight — a broken guard would fan out N calls for N refs).
 *   2. sealedKekVersion lags kekVersion ⇒ VAULT_LOCKED, cache NOT populated.
 *   3. Org A's blob on org B's row ⇒ canary mismatch, fail closed, NO
 *      lockout counter increment.
 *   4. /lock then a fresh app instance (models a cold pod) ⇒ still locked.
 *   5. adminLock then a fresh app instance ⇒ still locked, blob gone.
 *   6. Rotation ⇒ blob re-sealed at the new version inside finalizeRotation's
 *      transaction (C3).
 *   7. autoUnsealEnabled = false ⇒ byte-for-byte today's behavior.
 *
 * Test shape mirrors test/orgVault.e2e-spec.ts: boot the real AppModule
 * against real Postgres + the Vault testcontainer (globalSetup in
 * jest-integration.cjs), and drive the real OrgVaultService /
 * OrgVaultUnsealService / SecretRefService directly (no HTTP layer needed —
 * these are service-level, not route-level, assertions). Skipped cleanly
 * when Docker is unavailable (KF_E2E_VAULT=skip).
 *
 * "A fresh app instance" is the deliberately cheap stand-in for "a different
 * svc pod / a restarted pod": KDerivedCacheService and OrgVaultUnsealService's
 * in-flight map are both per-process state, so a SECOND `Test.createTestingModule`
 * compile gets its own instances of both while sharing the SAME Postgres row
 * and the SAME Vault backend — exactly the invariant that matters here,
 * without paying for an actual container restart.
 */
const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('K_derived sealed persistence — auto-unseal (RES-X-4, real Postgres + real Vault)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let orgVaultService: OrgVaultService;
  let orgVaultUnseal: OrgVaultUnsealService;
  let kDerivedCache: KDerivedCacheService;
  let unlockAttemptTracker: VaultUnlockAttemptTrackerService;
  let vaultClient: VaultClient;
  let secretRefService: SecretRefService;

  const seededOrgIds: string[] = [];
  const fixtures: SeededFixture[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();

    ds = module.get(DataSource);
    orgVaultService = module.get(OrgVaultService);
    orgVaultUnseal = module.get(OrgVaultUnsealService);
    kDerivedCache = module.get(KDerivedCacheService);
    unlockAttemptTracker = module.get(VaultUnlockAttemptTrackerService);
    vaultClient = module.get(VaultClient);
    secretRefService = module.get(SecretRefService);
  }, 90_000);

  afterAll(async () => {
    for (const orgId of seededOrgIds) {
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgId });
    }
    for (const fixture of fixtures) {
      await deleteSeededOrg(ds, fixture.org.organizationId);
    }
    await app.close();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // FlowRun.actorUserId is a uuid column (seedFlowRun below) — must be a real
  // UUID, not a free-form string (the audit-log actorId field elsewhere is
  // `text` and would have tolerated either).
  const USER_ID = randomUUID();
  const TOKEN_A = 'kderived-sealed-persistence-int-spec-token-org-a-32c';
  const TOKEN_B = 'kderived-sealed-persistence-int-spec-token-org-b-32c';

  /** Seed a fresh org, initialize its vault (autoUnsealEnabled defaults true — seals immediately), and track it for teardown. */
  async function initOrg(token: string): Promise<{ orgId: string; fixture: SeededFixture }> {
    const fixture = await seedOrgAndFlow(ds);
    fixtures.push(fixture);
    const orgId = fixture.org.organizationId;
    seededOrgIds.push(orgId);
    await withNewToken(orgVaultService, token).initialize(orgId, {}, USER_ID);
    return { orgId, fixture };
  }

  /** Seed a RUNNING FlowRun for `orgId` so resolveSecretsForRun can look it up. */
  async function seedFlowRun(fixture: SeededFixture): Promise<string> {
    const flowGraph = (fixture.flow as { data?: unknown }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const run = await ds.getRepository(FlowRun).save(
      ds.getRepository(FlowRun).create({
        organizationId: fixture.org.organizationId,
        flowId: fixture.flow.flowId,
        // FlowRun.actorUserId FKs to a real users row — USER_ID is a bare
        // UUID with no backing row, so use the seed user seedOrgAndFlow
        // already created (and deleteSeededOrg already tears down).
        actorUserId: fixture.seedUserId,
        status: RunStatusENUM.RUNNING,
        // RunsReconcilerService's boot-time orphan sweep (onApplicationBootstrap)
        // treats heartbeatAt IS NULL as an immediately-orphaned run REGARDLESS
        // of age and flips it RUNNING→FAILED — which the "fresh app instance"
        // tests below trigger on purpose (a second AppModule boot). A fresh
        // heartbeat keeps this run legitimately RUNNING through that sweep.
        heartbeatAt: new Date(),
        triggeredBy: RunTriggerENUM.MANUAL_UI,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: flowGraph,
      }),
    );
    return run.flowRunId;
  }

  async function createPhase2Secret(orgId: string, value: string): Promise<string> {
    const ref = await secretRefService.create(orgId, { name: `kderived-int-${randomUUID()}`, kind: SecretKindENUM.API_KEY, value }, USER_ID);
    return ref.secretRefId;
  }

  // ---------------------------------------------------------------------------
  // 1. Cold cache + valid blob ⇒ resolve succeeds with EXACTLY ONE
  //    transitDecryptServiceToken (single-flight negative control).
  // ---------------------------------------------------------------------------
  it('resolves via auto-unseal on a cold cache with exactly ONE transitDecryptServiceToken call across THREE concurrently-resolving refs', async () => {
    const { orgId, fixture } = await initOrg(TOKEN_A + '-t1');
    const flowRunId = await seedFlowRun(fixture);
    const values = { a: 'plain-value-a', b: 'plain-value-b', c: 'plain-value-c' };
    const refA = await createPhase2Secret(orgId, values.a);
    const refB = await createPhase2Secret(orgId, values.b);
    const refC = await createPhase2Secret(orgId, values.c);

    // Simulate a cold pod: evict the in-process cache. The seal blob written
    // opportunistically by initialize() is what should recover it.
    kDerivedCache.drop(orgId);
    expect(kDerivedCache.getForKekVersion(orgId, 1)).toBeUndefined();

    const spy = jest.spyOn(vaultClient, 'transitDecryptServiceToken');

    const { secrets } = await orgVaultService.resolveSecretsForRun(flowRunId, [refA, refB, refC], {});

    expect(secrets[refA]).toBe(values.a);
    expect(secrets[refB]).toBe(values.b);
    expect(secrets[refC]).toBe(values.c);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(`org-unseal-${orgId}`, expect.any(String));

    // Cache is now warm for follow-on resolves.
    expect(kDerivedCache.getForKekVersion(orgId, 1)).toBeInstanceOf(Buffer);
  });

  it('createPhase2 (SecretRefService.create) also auto-unseals on a cold cache — write-path parity with the read path', async () => {
    const { orgId } = await initOrg(TOKEN_A + '-t1w');
    kDerivedCache.drop(orgId);

    const spy = jest.spyOn(vaultClient, 'transitDecryptServiceToken');
    const ref = await secretRefService.create(orgId, { name: `kderived-int-write-${randomUUID()}`, kind: SecretKindENUM.API_KEY, value: 'write-path-value' }, USER_ID);

    expect(ref.wrappedDek).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);

    const resolved = await secretRefService.resolve(orgId, ref.secretRefId);
    expect(resolved).toBe('write-path-value');
  });

  // ---------------------------------------------------------------------------
  // 2. sealedKekVersion lags kekVersion ⇒ VAULT_LOCKED, cache NOT populated.
  // ---------------------------------------------------------------------------
  it('refuses auto-unseal when sealedKekVersion does not match the live kekVersion, and never touches Vault', async () => {
    const { orgId } = await initOrg(TOKEN_A + '-t2');
    // Corrupt the row directly: the seal blob claims a version the vault row
    // does not currently carry (simulates a stale/rolled-back blob without
    // needing an actual rotation).
    await ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { sealedKekVersion: 999 });
    kDerivedCache.drop(orgId);

    const spy = jest.spyOn(vaultClient, 'transitDecryptServiceToken');

    const result = await orgVaultUnseal.ensureUnsealed(orgId, 1);

    expect(result).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    expect(kDerivedCache.getForKekVersion(orgId, 1)).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // 3. Org A's blob on org B's row ⇒ canary mismatch, fail closed, NO lockout
  //    counter increment.
  // ---------------------------------------------------------------------------
  it('fails closed on a cross-org seal blob (canary mismatch) without incrementing the human-unlock lockout counter', async () => {
    const { orgId: orgAId } = await initOrg(TOKEN_A + '-t3a');
    const { orgId: orgBId } = await initOrg(TOKEN_B + '-t3b');

    // Encrypt org A's REAL K_derived under org B's own org-unseal key — this is
    // the realistic shape of the attack/bug (a blob that decrypts cleanly
    // under org B's key, so it passes the version gate, but whose PLAINTEXT is
    // wrong-org key material) rather than a cross-key Vault-level decrypt
    // error, which would fail closed for an uninteresting reason.
    const kDerivedA = deriveKDerived(TOKEN_A + '-t3a', orgAId);
    const crossOrgCiphertext = await vaultClient.transitEncrypt(`org-unseal-${orgBId}`, kDerivedA);
    await ds.getRepository(OrganizationVault).update({ organizationId: orgBId }, { sealedKDerived: crossOrgCiphertext, sealedKekVersion: 1 });
    kDerivedCache.drop(orgBId);

    expect(unlockAttemptTracker.isLockedOut(orgBId)).toBe(false);

    const result = await orgVaultUnseal.ensureUnsealed(orgBId, 1);

    expect(result).toBeUndefined();
    expect(kDerivedCache.getForKekVersion(orgBId, 1)).toBeUndefined();
    // The machine path must never feed the human-unlock lockout (spec §2.2 /
    // §5.3 step 5) — a corrupt/foreign blob must not lock a real admin out.
    expect(unlockAttemptTracker.isLockedOut(orgBId)).toBe(false);

    const auditRow = await ds.getRepository(SecretAccessLog).findOne({
      where: { organizationId: orgBId, action: SecretAccessActionENUM.KEK_AUTO_UNSEAL, succeeded: false },
      order: { createdAt: 'DESC' },
    });
    expect(auditRow?.errorReason).toBe('auto-unseal-canary-mismatch');
  });

  // ---------------------------------------------------------------------------
  // 4. /lock then a fresh app instance (cold pod) ⇒ still locked.
  // ---------------------------------------------------------------------------
  it('/lock persists — a fresh app instance (cold pod) cannot auto-unseal afterward', async () => {
    const { orgId, fixture } = await initOrg(TOKEN_A + '-t4');
    const refId = await createPhase2Secret(orgId, 'locked-after-me');

    await orgVaultService.lock(orgId, USER_ID);
    // Started after the lock: a run already in progress may finish (D14).
    const flowRunId = await seedFlowRun(fixture);

    const row = await ds.getRepository(OrganizationVault).findOneOrFail({ where: { organizationId: orgId } });
    expect(row.sealedKDerived).toBeNull();
    expect(row.sealedKekVersion).toBeNull();

    // Fresh DI container = fresh KDerivedCacheService + fresh OrgVaultUnsealService
    // in-flight map, sharing the SAME Postgres row and the SAME Vault backend —
    // the invariant that matters for "did this survive a restart", without the
    // cost of an actual container bounce.
    const module2 = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app2 = module2.createNestApplication();
    await app2.init();
    try {
      const orgVaultService2: OrgVaultService = module2.get(OrgVaultService);
      await expect(orgVaultService2.resolveSecretsForRun(flowRunId, [refId], {})).rejects.toMatchObject({ status: 503 });
    } finally {
      await app2.close();
    }
  }, 30_000);

  // ---------------------------------------------------------------------------
  // 5. adminLock then a fresh app instance ⇒ still locked, blob gone.
  // ---------------------------------------------------------------------------
  it('adminLock persists AND deletes the blob — a fresh app instance still refuses, and the blob is gone', async () => {
    const { orgId } = await initOrg(TOKEN_A + '-t5');

    await orgVaultService.adminLock(orgId, 'platform-admin-int');

    const row = await ds.getRepository(OrganizationVault).findOneOrFail({ where: { organizationId: orgId } });
    expect(row.status).toBe(OrgVaultStatusENUM.LOCKED);
    expect(row.sealedKDerived).toBeNull();
    expect(row.sealedKekVersion).toBeNull();

    const module2 = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app2 = module2.createNestApplication();
    await app2.init();
    try {
      const orgVaultUnseal2: OrgVaultUnsealService = module2.get(OrgVaultUnsealService);
      const result = await orgVaultUnseal2.ensureUnsealed(orgId, 1);
      expect(result).toBeUndefined();
    } finally {
      await app2.close();
    }
  }, 30_000);

  // ---------------------------------------------------------------------------
  // 6. Rotation ⇒ blob re-sealed at the new version inside finalizeRotation's
  //    transaction (C3).
  // ---------------------------------------------------------------------------
  it('rotate() re-seals the current slot at the NEW kekVersion, and the new blob auto-unseals to the new token', async () => {
    const oldToken = TOKEN_A + '-t6-old';
    const newToken = TOKEN_A + '-t6-new';
    const { orgId } = await initOrg(oldToken);

    const before = await ds.getRepository(OrganizationVault).findOneOrFail({ where: { organizationId: orgId } });
    expect(before.kekVersion).toBe(1);
    expect(before.sealedKekVersion).toBe(1);
    const sealedBefore = before.sealedKDerived;

    await withNewToken(orgVaultService, newToken).rotate(orgId, { currentToken: oldToken }, USER_ID);

    const after = await ds.getRepository(OrganizationVault).findOneOrFail({ where: { organizationId: orgId } });
    expect(after.kekVersion).toBe(2);
    // C3: the seal was re-written atomically WITH the kekVersion bump.
    expect(after.sealedKekVersion).toBe(2);
    expect(after.sealedKDerived).toBeTruthy();
    expect(after.sealedKDerived).not.toBe(sealedBefore);

    // Prove the NEW blob actually unseals to the NEW K_derived: cold the
    // cache and let a fresh unseal populate it, then compare against the
    // independently-derived expected value.
    kDerivedCache.drop(orgId);
    const unsealed = await orgVaultUnseal.ensureUnsealed(orgId, 2);
    expect(unsealed).toBeInstanceOf(Buffer);
    expect(unsealed).toEqual(deriveKDerived(newToken, orgId));
  });

  // ---------------------------------------------------------------------------
  // 7. autoUnsealEnabled = false ⇒ byte-for-byte today's behavior.
  // ---------------------------------------------------------------------------
  it('autoUnsealEnabled=false refuses auto-unseal and never calls Vault, even with a valid sealed blob present', async () => {
    const { orgId, fixture } = await initOrg(TOKEN_A + '-t7');
    const flowRunId = await seedFlowRun(fixture);
    const refId = await createPhase2Secret(orgId, 'opted-out-value');

    // The blob IS present and valid (initialize sealed it) — only the
    // opt-out flag differs from the happy path.
    const seeded = await ds.getRepository(OrganizationVault).findOneOrFail({ where: { organizationId: orgId } });
    expect(seeded.sealedKDerived).toBeTruthy();
    await ds.getRepository(OrganizationVault).update({ organizationId: orgId }, { autoUnsealEnabled: false });

    kDerivedCache.drop(orgId);
    const spy = jest.spyOn(vaultClient, 'transitDecryptServiceToken');

    const direct = await orgVaultUnseal.ensureUnsealed(orgId, 1);
    expect(direct).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();

    // Byte-for-byte today's behavior: resolveSecretsForRun still throws
    // VAULT_LOCKED (503) on a cold cache — no silent auto-unseal.
    await expect(orgVaultService.resolveSecretsForRun(flowRunId, [refId], {})).rejects.toMatchObject({ status: 503 });
  });
});
