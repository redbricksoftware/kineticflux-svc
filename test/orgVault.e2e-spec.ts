/**
 * OrgVault e2e — happy-path suite (Task 13.1).
 *
 * Test shape: NestJS TestingModule + real Postgres (docker `postgresdb`) +
 * stub VaultClient (replaces the real Vault HTTP client). This is the same
 * approach used by svc/test/secretRefs/secretRef.controller.e2e-spec.ts.
 *
 * The stub VaultClient simulates the Vault Transit + KV operations with a
 * deterministic in-memory encryption scheme so the full service logic
 * (HKDF derivation, AES-GCM inner-wrap, Shamir split/combine, canary
 * verify, resolve-secrets chain-decrypt) runs against real code on real DB rows.
 *
 * Covered scenarios:
 *  1. initialize — creates vault, returns generatedToken + recovery shares
 *  2. create 3 SecretRefs — each row has migrationState=PHASE2, wrappedDek non-null
 *  3. lock — evicts K_derived cache
 *  4. create SecretRef while locked → 409 VAULT_LOCKED
 *  5. verify-token — repopulates cache
 *  6. create another SecretRef while unlocked → PHASE2
 *  7. resolve-secrets via internal endpoint → plaintext map
 *  8. rotate — bumps kekVersion
 *  9. resolve-secrets post-rotation → still works
 * 10. sensitive-value leak check — no cipherblobs appear in non-init/non-internal responses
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
// Stub VaultClient
//
// Simulates Vault Transit encrypt/decrypt with a deterministic AES-GCM scheme.
// Also maintains an in-memory KV store so kvWriteVersion/kvReadVersion round-trip
// correctly — this is required because resolveSecretsForRun reads the KV-stored
// ciphertext of the secret value and expects it to be the AES-GCM blob written
// by SecretRefService.createPhase2().
// ---------------------------------------------------------------------------

/**
 * Build a self-contained stub VaultClient for one test suite.
 * Each call returns a fresh instance with its own Transit key and KV store,
 * preventing cross-suite state leakage when all three orgVault suites run
 * in the same Jest worker process.
 */
function buildStubVaultClient(): Partial<VaultClient> & Record<string, jest.Mock> {
  // Per-instance master key so transit encrypt/decrypt is self-contained.
  const masterKey = crypto.randomBytes(32);
  // Per-instance KV store: path → { value, version }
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
    transitDecrypt: jest.fn().mockImplementation((_k: string, ct: string, _opts: unknown) => transitDecrypt(_k, ct)),
    transitRotateKey: jest.fn().mockResolvedValue(undefined),
    transitConfigKey: jest.fn().mockResolvedValue(undefined),
    kvWriteVersion: jest.fn().mockImplementation((path: string, value: string) => kvWrite(path, value)),
    kvReadVersion: jest.fn().mockImplementation((path: string) => kvRead(path)),
    kvRollback: jest.fn().mockResolvedValue(undefined),
    kvDestroyVersions: jest.fn().mockResolvedValue(undefined),
    identityCreateEntity: jest.fn().mockResolvedValue({ entityId: `stub-entity-${Date.now()}-${Math.random()}` }),
    tokenCreate: jest.fn().mockResolvedValue({ clientToken: 'stub-child-token' }),
    read: jest.fn().mockResolvedValue('stub-read-value'),
    write: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('OrgVault happy-path (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let kDerivedCache: KDerivedCacheService;
  let stubVault: ReturnType<typeof buildStubVaultClient>;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;
  let internalToken: string;

  // Captured across steps
  let capturedToken: string;
  let capturedShares: string[];
  let createdSecretRefIds: string[] = [];
  let flowRunId: string;

  beforeAll(async () => {
    internalToken = 'e2e-internal-token-with-sufficient-length-for-guard';
    process.env.SVC_INTERNAL_TOKEN = internalToken;

    stubVault = buildStubVaultClient();

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(stubVault)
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
      PermissionENUM.FLOW_EDIT,
    ], RoleENUM.ADMIN);

    // Seed a FlowRun so resolve-secrets can look it up.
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
    // Cleanup in FK order: SecretAccessLog → OrgVaultRecoveryShare → OrganizationVault →
    // FlowRun → SecretRef → org (deleteSeededOrg handles the rest)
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
  // Step 1 — Initialize vault with 3-of-5 recovery shares
  // ---------------------------------------------------------------------------
  it('step 1: POST /vault/initialize — creates vault + returns generatedToken + 5 shares', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        recovery: { totalShares: 5, threshold: 3 },
      });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('ACTIVE');
    expect(res.body.kekVersion).toBe(1);
    expect(res.body.sharesGenerated).toBe(5);
    expect(Array.isArray(res.body.recoveryShares)).toBe(true);
    expect(res.body.recoveryShares).toHaveLength(5);
    expect(typeof res.body.generatedToken).toBe('string');
    expect((res.body.generatedToken as string).length).toBeGreaterThanOrEqual(32);

    capturedToken = res.body.generatedToken as string;
    capturedShares = res.body.recoveryShares as string[];

    // Verify row in DB
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(vaultRow.status).toBe('ACTIVE');
    expect(vaultRow.kekVersion).toBe(1);
    expect(vaultRow.canaryCiphertext).toBeTruthy();
    expect(vaultRow.transitKeyName).toBe(`org-kek-${fixture.org.organizationId}`);

    // Verify 5 recovery share rows
    const shareRows = await ds.getRepository(OrgVaultRecoveryShare).find({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(shareRows).toHaveLength(5);
  });

  // ---------------------------------------------------------------------------
  // Step 2 — Create 3 SecretRefs → each gets PHASE2 + wrappedDek
  // ---------------------------------------------------------------------------
  it('step 2: create 3 SecretRefs — each row has migrationState=PHASE2 and non-null wrappedDek', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await request(app.getHttpServer())
        .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ name: `e2e-secret-${i}`, kind: SecretKindENUM.API_KEY, value: `plaintext-value-${i}` });

      expect(res.status).toBe(201);
      expect(res.body.secretRefId).toBeTruthy();
      createdSecretRefIds.push(res.body.secretRefId as string);
    }

    // Verify DB rows
    for (const id of createdSecretRefIds) {
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: id } });
      expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
      expect(ref.wrappedDek).toBeTruthy();
      expect(ref.kekVersion).toBe(1);
    }
  });

  // ---------------------------------------------------------------------------
  // Step 3 — Lock vault
  // ---------------------------------------------------------------------------
  it('step 3: POST /vault/lock — evicts cache, returns { locked: true }', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/lock`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('LOCKED');

    // Cache should be cold
    const cached = kDerivedCache.getForKekVersion(fixture.org.organizationId, 1);
    expect(cached).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — Create SecretRef while locked → 409
  // ---------------------------------------------------------------------------
  it('step 4: create SecretRef while vault locked → 409 VAULT_LOCKED', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ name: 'locked-attempt', kind: SecretKindENUM.GENERIC, value: 'value' });

    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('VAULT_LOCKED');
  });

  // ---------------------------------------------------------------------------
  // Step 5 — Verify-token → repopulates cache
  // ---------------------------------------------------------------------------
  it('step 5: POST /vault/verify-token — repopulates K_derived cache', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/verify-token`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ orgToken: capturedToken });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);

    // Cache should be warm again
    const cached = kDerivedCache.getForKekVersion(fixture.org.organizationId, 1);
    expect(cached).toBeInstanceOf(Buffer);
    expect(cached!.length).toBe(32);
  });

  // ---------------------------------------------------------------------------
  // Step 6 — Create another SecretRef after unlock → PHASE2
  // ---------------------------------------------------------------------------
  it('step 6: create SecretRef after unlock → PHASE2', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ name: 'post-unlock-secret', kind: SecretKindENUM.GENERIC, value: 'unlocked-value' });

    expect(res.status).toBe(201);
    const refId = res.body.secretRefId as string;
    createdSecretRefIds.push(refId);

    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: refId } });
    expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
    expect(ref.wrappedDek).toBeTruthy();
  });

  // ---------------------------------------------------------------------------
  // Step 7 — Resolve secrets via internal endpoint
  // ---------------------------------------------------------------------------
  it('step 7: POST /internal/runs/:runId/resolve-secrets → plaintext map', async () => {
    const res = await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/resolve-secrets`)
      .set('Authorization', `Bearer ${internalToken}`)
      .send({ secretRefIds: createdSecretRefIds });

    expect([200, 201]).toContain(res.status);
    expect(res.body.secrets).toBeDefined();
    for (const id of createdSecretRefIds) {
      expect(typeof res.body.secrets[id]).toBe('string');
      expect((res.body.secrets[id] as string).length).toBeGreaterThan(0);
    }
  });

  // ---------------------------------------------------------------------------
  // Step 8 — Rotate vault
  // ---------------------------------------------------------------------------
  it('step 8: POST /vault/rotate — bumps kekVersion and returns success', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${fixture.org.organizationId}/vault/rotate`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ currentToken: capturedToken });

    expect(res.status).toBe(200);
    expect(res.body.kekVersion).toBe(2);
    expect(typeof res.body.generatedToken).toBe('string');

    capturedToken = res.body.generatedToken as string;

    // Verify DB kekVersion bumped
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(vaultRow.kekVersion).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // Step 9 — Resolve secrets post-rotation → still works
  // ---------------------------------------------------------------------------
  it('step 9: resolve-secrets post-rotation → still returns plaintext', async () => {
    // After rotation, all refs should have kekVersion=2; cache should hold new K_derived.
    const res = await request(app.getHttpServer())
      .post(`/internal/runs/${flowRunId}/resolve-secrets`)
      .set('Authorization', `Bearer ${internalToken}`)
      .send({ secretRefIds: createdSecretRefIds });

    expect([200, 201]).toContain(res.status);
    for (const id of createdSecretRefIds) {
      expect(typeof res.body.secrets[id]).toBe('string');
    }
  });

  // ---------------------------------------------------------------------------
  // Step 10 — No cipherblobs in non-init/non-internal responses
  // ---------------------------------------------------------------------------
  it('step 10: vault/status + secret-refs list responses do not leak wrappedDek / canary ciphertext', async () => {
    const [statusRes, listRes] = await Promise.all([
      request(app.getHttpServer())
        .get(`/organizations/${fixture.org.organizationId}/vault/status`)
        .set('Authorization', `Bearer ${admin.accessToken}`),
      request(app.getHttpServer())
        .get(`/organizations/${fixture.org.organizationId}/secret-refs`)
        .set('Authorization', `Bearer ${admin.accessToken}`),
    ]);

    const sensitivePatterns = [
      // vault:vN: ciphertext prefix
      /vault:v\d+:/,
      // base64 blobs 64+ chars that could be canary ciphertext or wrappedDek
      // (we look specifically for our stub prefix)
    ];

    for (const res of [statusRes, listRes]) {
      const body = JSON.stringify(res.body);
      for (const pattern of sensitivePatterns) {
        expect(body).not.toMatch(pattern);
      }
      // wrappedDek must not appear in any list/status response body
      expect(body).not.toContain('wrappedDek');
      // canaryCiphertext must not appear
      expect(body).not.toContain('canaryCiphertext');
    }

    // status response should only have safe fields
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toHaveProperty('status');
    expect(statusRes.body).toHaveProperty('kekVersion');
    expect(statusRes.body).not.toHaveProperty('canaryExpected');

    // list response items should not expose vault internals
    expect(listRes.status).toBe(200);
    for (const item of listRes.body as unknown[]) {
      const serialized = JSON.stringify(item);
      expect(serialized).not.toContain('wrappedDek');
      expect(serialized).not.toContain('canaryCiphertext');
    }
  });
});
