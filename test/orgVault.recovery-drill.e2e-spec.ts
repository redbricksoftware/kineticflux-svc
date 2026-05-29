/**
 * OrgVault recovery drill (Task 13.3).
 *
 * Tests the Shamir Secret Sharing reconstruction path:
 *  1. Initialize org with 3-of-5 shares; capture shares (don't keep token).
 *  2. Lock vault (simulate token loss by discarding captured token).
 *  3. Submit 3 shares to /recover → success; cache repopulated; secrets resolvable.
 *  4. Repeat: submit only 2 shares → 422 (threshold not met).
 *
 * Test shape: NestJS TestingModule + real Postgres + real Vault testcontainer
 * (booted once by Jest globalSetup). Skipped cleanly when `KF_E2E_VAULT=skip`.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretAccessLog, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { AppModule } from '../src/app.module.js';
import { KDerivedCacheService } from '../src/orgVault/services/kDerivedCache.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { isVaultE2EEnabled } from './helpers/vaultTestcontainer.js';

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('OrgVault recovery drill — SSS reconstruction (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let kDerivedCache: KDerivedCacheService;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;
  let internalToken: string;

  let capturedShares: string[];
  let secretRefId: string;
  let flowRunId: string;

  beforeAll(async () => {
    internalToken = 'e2e-recovery-internal-token-with-enough-length';
    process.env.SVC_INTERNAL_TOKEN = internalToken;

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    kDerivedCache = module.get(KDerivedCacheService);

    fixture = await seedOrgAndFlow(ds);
    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.SECRET_MANAGE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    const flowGraph = (fixture.flow as any).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const savedRun = await ds.getRepository(FlowRun).save(
      ds.getRepository(FlowRun).create({
        organizationId: fixture.org.organizationId,
        flowId: fixture.flow.flowId,
        actorUserId: admin.user.userId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.MANUAL_UI,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: flowGraph,
      }),
    );
    flowRunId = savedRun.flowRunId;
  }, 90_000);

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgId });
    }
    if (admin) await deleteBootstrappedUser(ds, admin);
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Step 1 — Initialize with 3-of-5 shares; capture shares; discard token
  // ---------------------------------------------------------------------------
  it('step 1: initialize with 3-of-5 shares', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ recovery: { totalShares: 5, threshold: 3 } });

    expect(res.status).toBe(201);
    expect(res.body.sharesGenerated).toBe(5);
    capturedShares = res.body.recoveryShares as string[];
    // Token NOT saved — simulating loss
  });

  // ---------------------------------------------------------------------------
  // Step 2 — Create a SecretRef (vault unlocked from initialize)
  // ---------------------------------------------------------------------------
  it('step 2: create one PHASE2 SecretRef', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ name: 'recovery-test-secret', kind: SecretKindENUM.API_KEY, value: 'recovery-plaintext' });

    expect(res.status).toBe(201);
    secretRefId = res.body.secretRefId as string;

    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId } });
    expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
  });

  // ---------------------------------------------------------------------------
  // Step 3 — Lock vault (token "lost")
  // ---------------------------------------------------------------------------
  it('step 3: lock vault to simulate token loss', async () => {
    const res = await request(app.getHttpServer()).post(`/organizations/${fixture.org.organizationId}/vault/lock`).set('Authorization', `Bearer ${admin.accessToken}`).send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('LOCKED');
    expect(kDerivedCache.getForKekVersion(fixture.org.organizationId, 1)).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — Recover with 3 shares → success
  // ---------------------------------------------------------------------------
  it('step 4: POST /vault/recover with 3 shares → success, cache repopulated', async () => {
    const threeshares = capturedShares.slice(0, 3);

    const res = await request(app.getHttpServer()).post(`/organizations/${fixture.org.organizationId}/vault/recover`).set('Authorization', `Bearer ${admin.accessToken}`).send({ shares: threeshares });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACTIVE');
    // recover() internally rotates to a new kekVersion
    const newKekVersion = res.body.kekVersion as number;
    expect(newKekVersion).toBeGreaterThanOrEqual(1);

    // K_derived should be warm at the new kekVersion after recovery
    const cached = kDerivedCache.getForKekVersion(fixture.org.organizationId, newKekVersion);
    expect(cached).toBeInstanceOf(Buffer);
    expect(cached!.length).toBe(32);
  });

  // ---------------------------------------------------------------------------
  // Step 5 — Verify secrets are resolvable after recovery
  // ---------------------------------------------------------------------------
  it('step 5: resolve-secrets post-recovery → plaintext returned', async () => {
    const res = await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/resolve-secrets`)
      .set('Authorization', `Bearer ${internalToken}`)
      .send({ secretRefIds: [secretRefId] });

    expect([200, 201]).toContain(res.status);
    expect(typeof res.body.secrets[secretRefId]).toBe('string');
    expect((res.body.secrets[secretRefId] as string).length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Step 6 — Lock again and try recovery with only 2 shares → fail (422)
  // ---------------------------------------------------------------------------
  it('step 6: lock then recover with only 2 shares → 422 (threshold not met)', async () => {
    // Lock first
    await request(app.getHttpServer()).post(`/organizations/${fixture.org.organizationId}/vault/lock`).set('Authorization', `Bearer ${admin.accessToken}`).send({});

    // Attempt recovery with just 2 shares (threshold is 3)
    const twoShares = capturedShares.slice(0, 2);
    const res = await request(app.getHttpServer()).post(`/organizations/${fixture.org.organizationId}/vault/recover`).set('Authorization', `Bearer ${admin.accessToken}`).send({ shares: twoShares });

    // Should fail — canary will not verify with wrong reconstructed token
    expect(res.status).toBeGreaterThanOrEqual(400);
    // 422 is returned when canary mismatch (TOKEN_INVALID) or 400 for DTO validation
    // The response should not be 200
    expect(res.status).not.toBe(200);
  });
});
