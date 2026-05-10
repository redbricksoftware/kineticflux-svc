/**
 * OrgVault resume-rotation drill (Task 13.4).
 *
 * Simulates mid-rotation crash and verifies /resume-rotation recovers cleanly.
 *
 * Steps:
 *  1. Initialize vault with 4 PHASE2 SecretRefs.
 *  2. Start /rotate with transitDecrypt stubbed to throw on call #2.
 *     → rotation throws partway through rewrap loop (partial state: some refs
 *       at new kekVersion, some at old; pendingKekVersion set on vault row).
 *  3. Simulate svc restart by evicting KDerivedCacheService for this org.
 *  4. Call /resume-rotation with currentToken + newToken.
 *  5. Assert: all refs at new kekVersion; resolve-secrets succeeds.
 *
 * Test shape: NestJS TestingModule + real Postgres + stub VaultClient.
 * The stub's transitDecrypt implementation is swapped mid-test via Jest mock.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import * as crypto from 'crypto';
import {
  FlowRun,
  OrganizationVault,
  OrgVaultRecoveryShare,
  PermissionENUM,
  RoleENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  SecretAccessLog,
  SecretKindENUM,
  SecretRef,
} from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretRefMigrationState.enum';
import { AppModule } from '../src/app.module';
import { VaultClient } from '../src/secretRefs/services/vault.client';
import { KDerivedCacheService } from '../src/orgVault/services/kDerivedCache.service';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures';

// Stub factory and helpers are inlined in beforeAll to avoid module-level state
// that would leak between suites running in the same Jest worker.

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('OrgVault resume-rotation drill (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let kDerivedCache: KDerivedCacheService;
  let vaultClientMock: Record<string, jest.Mock>;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;
  let internalToken: string;

  let capturedOldToken: string;
  let capturedNewToken: string;
  let secretRefIds: string[] = [];
  let flowRunId: string;
  // Saved original transitDecrypt impl for restoration after fault injection.
  let originalTransitDecrypt: ((...args: unknown[]) => unknown) | undefined;

  beforeAll(async () => {
    internalToken = 'e2e-resume-rotation-internal-token-enough-length';
    process.env.SVC_INTERNAL_TOKEN = internalToken;

    // Per-instance transit key and KV store — prevents leakage when suites
    // run in the same Jest worker.
    const masterKey = crypto.randomBytes(32);
    const kv = new Map<string, { value: string; version: number }>();

    function transitEncrypt(_k: string, plaintext: Buffer): Promise<string> {
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Promise.resolve('vault:v1:' + Buffer.concat([nonce, ct, tag]).toString('base64'));
    }

    function transitDecrypt(_k: string, ciphertext: string): Promise<Buffer> {
      const raw = Buffer.from(ciphertext.replace(/^vault:v\d+:/, ''), 'base64');
      const nonce = raw.subarray(0, 12);
      const tag = raw.subarray(raw.length - 16);
      const ct = raw.subarray(12, raw.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
      decipher.setAuthTag(tag);
      return Promise.resolve(Buffer.concat([decipher.update(ct), decipher.final()]));
    }

    // Build a mutable stub — we'll swap transitDecrypt's implementation mid-test.
    const encryptMock = jest.fn().mockImplementation(transitEncrypt);
    const decryptMock = jest.fn().mockImplementation((_k: string, ct: string, _o: unknown) => transitDecrypt(_k, ct));

    vaultClientMock = {
      transitCreateKey: jest.fn().mockResolvedValue(undefined),
      transitEncrypt: encryptMock,
      transitDecrypt: decryptMock,
      transitRotateKey: jest.fn().mockResolvedValue(undefined),
      transitConfigKey: jest.fn().mockResolvedValue(undefined),
      kvWriteVersion: jest.fn().mockImplementation((path: string, value: string) => {
        const existing = kv.get(path);
        const version = existing ? existing.version + 1 : 1;
        kv.set(path, { value, version });
        return Promise.resolve({ version });
      }),
      kvReadVersion: jest.fn().mockImplementation((path: string) => {
        const stored = kv.get(path);
        if (!stored) throw new Error(`stub: KV path not found: ${path}`);
        return Promise.resolve({ value: stored.value, version: stored.version });
      }),
      kvRollback: jest.fn().mockResolvedValue(undefined),
      kvDestroyVersions: jest.fn().mockResolvedValue(undefined),
      identityCreateEntity: jest.fn().mockResolvedValue({ entityId: `stub-entity-resume-${Date.now()}-${Math.random()}` }),
      tokenCreate: jest.fn().mockResolvedValue({ clientToken: 'stub-child-token' }),
      read: jest.fn().mockResolvedValue('value'),
      write: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };

    // Save the original transitDecrypt implementation for fault injection restore.
    originalTransitDecrypt = vaultClientMock['transitDecrypt'].getMockImplementation();

    module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(vaultClientMock)
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    kDerivedCache = module.get(KDerivedCacheService);

    fixture = await seedOrgAndFlow(ds);
    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [
      PermissionENUM.MANAGE_ORG_VAULT,
      PermissionENUM.VIEW_ORG_VAULT_STATUS,
      PermissionENUM.SECRET_MANAGE,
      PermissionENUM.FLOW_READ,
    ], RoleENUM.ADMIN);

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
  // Step 1 — Initialize + create 4 SecretRefs
  // ---------------------------------------------------------------------------
  it('step 1: initialize vault', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({});

    expect(res.status).toBe(201);
    capturedOldToken = res.body.generatedToken as string;
    expect(typeof capturedOldToken).toBe('string');
    expect(capturedOldToken.length).toBeGreaterThanOrEqual(32);
  });

  it('step 1b: create 4 PHASE2 SecretRefs', async () => {
    for (let i = 0; i < 4; i++) {
      const res = await request(app.getHttpServer())
        .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ name: `resume-secret-${i}`, kind: SecretKindENUM.GENERIC, value: `plaintext-${i}` });

      expect(res.status).toBe(201);
      secretRefIds.push(res.body.secretRefId as string);
    }

    // All refs at kekVersion 1
    for (const id of secretRefIds) {
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: id } });
      expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
      expect(ref.kekVersion).toBe(1);
    }
  });

  // ---------------------------------------------------------------------------
  // Step 2 — Start /rotate with fault injected on 2nd transitDecrypt call
  // ---------------------------------------------------------------------------
  it('step 2: /rotate fails mid-rewrap (transitDecrypt throws on 2nd call)', async () => {
    // The rewrap loop calls transitDecrypt once per ref.
    // After the 1st successful decrypt, the 2nd call will throw.
    // This simulates a crash after partially rewrapping the first batch.
    let decryptCallCount = 0;
    vaultClientMock['transitDecrypt'].mockImplementation((_k: string, ct: string, _o: unknown) => {
      decryptCallCount++;
      if (decryptCallCount === 2) {
        throw new Error('stub: simulated Vault Transit failure on 2nd call');
      }
      return originalTransitDecrypt!(_k, ct, _o);
    });

    // Also generate the newToken deterministically for resume-rotation later
    const newToken = 'e2e-resume-new-token-with-sufficient-entropy-for-vault-spec';
    capturedNewToken = newToken;

    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/rotate`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ currentToken: capturedOldToken, newToken });

    // Rotation throws due to fault injection → 5xx
    expect(res.status).toBeGreaterThanOrEqual(500);

    // Verify partial state in DB: vault row has pendingKekVersion set
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    // pendingKekVersion should be set (rotation was started before the crash)
    expect(vaultRow.pendingKekVersion).toBe(2);
    // kekVersion should still be 1 (finalize did not run)
    expect(vaultRow.kekVersion).toBe(1);

    // Some refs may be at kekVersion 2 (the ones rewrapped before the crash)
    const refsAtNew = await ds.getRepository(SecretRef).find({
      where: { organizationId: fixture.org.organizationId, kekVersion: 2 },
    });
    // With the fault on 2nd call: at most 1 ref should be at version 2
    // (depends on batch processing; the point is it's partial, not all 4)
    expect(refsAtNew.length).toBeGreaterThanOrEqual(0);
    expect(refsAtNew.length).toBeLessThan(4);
  });

  // ---------------------------------------------------------------------------
  // Step 3 — Simulate svc restart by evicting cache
  // ---------------------------------------------------------------------------
  it('step 3: evict KDerivedCacheService (simulate svc restart)', () => {
    kDerivedCache.drop(fixture.org.organizationId);
    expect(kDerivedCache.getForKekVersion(fixture.org.organizationId, 1)).toBeUndefined();
    expect(kDerivedCache.getForKekVersion(fixture.org.organizationId, 2)).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — Resume rotation with both tokens
  // ---------------------------------------------------------------------------
  it('step 4: POST /vault/resume-rotation → completes rotation', async () => {
    // Restore transitDecrypt to the normal per-instance implementation
    vaultClientMock['transitDecrypt'].mockImplementation(originalTransitDecrypt!);

    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/resume-rotation`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ currentToken: capturedOldToken, newToken: capturedNewToken });

    expect(res.status).toBe(200);
    expect(res.body.kekVersion).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // Step 5 — Verify all refs at kekVersion 2 and secrets resolvable
  // ---------------------------------------------------------------------------
  it('step 5: all SecretRefs have kekVersion=2 after resume', async () => {
    for (const id of secretRefIds) {
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: id } });
      expect(ref.kekVersion).toBe(2);
      expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
    }
  });

  it('step 5b: vault row shows kekVersion=2 and no pending rotation', async () => {
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(vaultRow.kekVersion).toBe(2);
    expect(vaultRow.pendingKekVersion).toBeNull();
    expect(vaultRow.pendingCanaryCiphertext).toBeNull();
  });

  it('step 5c: resolve-secrets post-resume-rotation → plaintext returned', async () => {
    const res = await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/resolve-secrets`)
      .set('Authorization', `Bearer ${internalToken}`)
      .send({ secretRefIds });

    expect([200, 201]).toContain(res.status);
    for (const id of secretRefIds) {
      expect(typeof res.body.secrets[id]).toBe('string');
      expect((res.body.secrets[id] as string).length).toBeGreaterThan(0);
    }
  });
});
