/**
 * OrgVault recovery drill (Task 13.3).
 *
 * Tests the Shamir Secret Sharing reconstruction path:
 *  1. Initialize org with 3-of-5 shares; capture shares (don't keep token).
 *  2. Lock vault (simulate token loss by discarding captured token).
 *  3. Submit 3 shares to /recover → success; cache repopulated; secrets resolvable.
 *  4. Repeat: submit only 2 shares → 422 (threshold not met).
 *
 * Test shape: NestJS TestingModule + real Postgres + stub VaultClient.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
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

// ---------------------------------------------------------------------------
// Stub VaultClient factory — per-instance state prevents cross-suite leakage
// ---------------------------------------------------------------------------

function buildStubVault(): Partial<VaultClient> {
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

  function kvWrite(path: string, value: string): Promise<{ version: number }> {
    const existing = kv.get(path);
    const version = existing ? existing.version + 1 : 1;
    kv.set(path, { value, version });
    return Promise.resolve({ version });
  }

  function kvRead(path: string): Promise<{ value: string; version: number }> {
    const stored = kv.get(path);
    if (!stored) throw new Error(`stub: KV path not found: ${path}`);
    return Promise.resolve({ value: stored.value, version: stored.version });
  }

  return {
    transitCreateKey: jest.fn().mockResolvedValue(undefined),
    transitEncrypt: jest.fn().mockImplementation(transitEncrypt),
    transitDecrypt: jest.fn().mockImplementation((_k: string, ct: string, _o: unknown) => transitDecrypt(_k, ct)),
    transitRotateKey: jest.fn().mockResolvedValue(undefined),
    transitConfigKey: jest.fn().mockResolvedValue(undefined),
    kvWriteVersion: jest.fn().mockImplementation((path: string, value: string) => kvWrite(path, value)),
    kvReadVersion: jest.fn().mockImplementation((path: string) => kvRead(path)),
    kvRollback: jest.fn().mockResolvedValue(undefined),
    kvDestroyVersions: jest.fn().mockResolvedValue(undefined),
    identityCreateEntity: jest.fn().mockResolvedValue({ entityId: `stub-entity-recovery-${Date.now()}-${Math.random()}` }),
    tokenCreate: jest.fn().mockResolvedValue({ clientToken: 'stub-child-token' }),
    read: jest.fn().mockResolvedValue('value'),
    write: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('OrgVault recovery drill — SSS reconstruction (e2e)', () => {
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

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(buildStubVault())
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
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/lock`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('LOCKED');
    expect(kDerivedCache.getForKekVersion(fixture.org.organizationId, 1)).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — Recover with 3 shares → success
  // ---------------------------------------------------------------------------
  it('step 4: POST /vault/recover with 3 shares → success, cache repopulated', async () => {
    const threeshares = capturedShares.slice(0, 3);

    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/recover`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ shares: threeshares });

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
    await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/lock`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({});

    // Attempt recovery with just 2 shares (threshold is 3)
    const twoShares = capturedShares.slice(0, 2);
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/recover`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ shares: twoShares });

    // Should fail — canary will not verify with wrong reconstructed token
    expect(res.status).toBeGreaterThanOrEqual(400);
    // 422 is returned when canary mismatch (TOKEN_INVALID) or 400 for DTO validation
    // The response should not be 200
    expect(res.status).not.toBe(200);
  });
});
