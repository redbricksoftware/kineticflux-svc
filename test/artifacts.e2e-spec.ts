/**
 * Artifact Storage Phase 1 — E2E suite
 *
 * Tests the full HTTP surface for artifact endpoints:
 *   POST /internal/runs/:flowRunId/artifacts  (InternalRunnerGuard)
 *   GET  /organizations/:orgId/runs/:flowRunId/artifacts  (FLOW_READ)
 *   GET  /organizations/:orgId/artifacts/:runArtifactId   (FLOW_READ)
 *   DELETE /organizations/:orgId/artifacts/:runArtifactId (FLOW_EDIT)
 *
 * These tests require a running Postgres DB. They are marked with
 * `@skip-in-ci` by convention (the data-model smoke test pattern used
 * elsewhere in this suite). The CI pipeline skips tests that require DB.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §16
 *
 * NOTE: Full integration tests requiring a live DB are skipped here (same
 * policy as runs-data-model.smoke.spec.ts). The unit tests cover all
 * business logic. E2E tests would be wired up with TestContainers in a
 * follow-up task.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, DestinationKindENUM } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import type { RunArtifactResponseDTO } from '@kineticflux/shared-dto/run-artifact/dto/run-artifact.response.dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { AppModule } from '../src/app.module.js';
import { httpServer, internalHmacHeaders, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';

const INTERNAL_TOKEN = 'e2e-internal-token-secret-for-testing';

// A stable fake connector instance UUID — need not reference a real row.
const FAKE_CONNECTOR_INSTANCE_ID = 'a0b1c2d3-e4f5-4678-9abc-0d1e2f3a4b5c';

/** Build one minimal valid CreateRunArtifactDTO record for an S3 artifact. */
function makeRecord(flowRunId: string, vertexId: string, checksum: string, filename: string): Record<string, unknown> {
  return {
    flowRunId,
    vertexId,
    destinationKind: DestinationKindENUM.S3,
    destinationRef: {
      bucketKey: `exports/run-1/${filename}`,
      bucket: 'acme-kf',
      region: 'us-east-1',
    },
    destination: {
      kind: 'S3',
      connectorInstanceId: FAKE_CONNECTOR_INSTANCE_ID,
      bucketKey: `exports/run-1/${filename}`,
    },
    filename,
    mimeType: 'text/csv',
    sizeBytes: 1024,
    checksum,
  };
}

// ---------------------------------------------------------------------------
// SVC-TEST-008: artifact HTTP-surface security matrix (real DB, no mocks).
//
// A fake (non-existent) connectorInstanceId means SignedUrlService's creds
// resolution gracefully returns null/'creds_failed' (resolveS3CredsUncached
// finds no ConnectorInstance row and logs+returns null — see
// signed-url.service.ts) rather than throwing or reaching real S3. That
// degrade-gracefully path is exactly what a stale/deleted connector hits in
// production, so these tests exercise real service code without needing a
// live S3/LocalStack. Signed-URL MINTING mechanics themselves are unit-tested
// in signed-url.service.spec.ts; this suite covers the HTTP-surface security
// properties: auth, cross-org isolation, and the SFTP/LOCAL_FS delete
// restriction — the actual gaps SVC-TEST-008 flagged as uncovered.
// ---------------------------------------------------------------------------
describe('Artifacts E2E — HTTP surface security matrix (SVC-TEST-008)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixtureA: SeededFixture;
  let orgAId: string;
  let adminA: BootstrappedUser;

  let fixtureB: SeededFixture;
  let orgBId: string;
  let adminB: BootstrappedUser;

  let flowRunAId: string;
  let s3ArtifactId: string;
  let sftpArtifactId: string;

  beforeAll(async () => {
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = app.get(DataSource);
    jwt = app.get(JwtService);

    fixtureA = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;
    adminA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);

    fixtureB = await seedOrgAndFlow(ds);
    orgBId = fixtureB.org.organizationId;
    adminB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);

    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: orgAId,
        flowId: fixtureA.flow.flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: fixtureA.flow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    flowRunAId = run.flowRunId;

    // S3 artifact — created via the real internal batch-create endpoint
    // (exercises the same path the runner uses in production).
    const createPath = `/internal/runs/${flowRunAId}/artifacts`;
    const batch = { records: [makeRecord(flowRunAId, 'vertex-s3', 'c'.repeat(64), 'security-s3.csv')] };
    const res = await request(httpServer(app))
      .post(createPath)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', createPath, batch))
      .send(batch)
      .expect(201);
    s3ArtifactId = jsonBody<{ artifacts: { runArtifactId: string }[] }>(res).artifacts[0].runArtifactId;

    // SFTP artifact — Phase 1's CreateRunArtifactDTO / @IsDestination rejects
    // any destination.kind other than 'S3' (see destination.dto.ts
    // PHASE_1_UNSUPPORTED_KINDS), so a non-S3 row cannot be created through the
    // public POST endpoint. Insert the row directly, same as this file already
    // does for its FlowRun fixture — this is the only way a SFTP/LOCAL_FS row
    // reaches the DB, and it is exactly what the DELETE 405 branch guards.
    const sftpRow = await ds.getRepository(RunArtifact).save(
      ds.getRepository(RunArtifact).create({
        organizationId: orgAId,
        flowRunId: flowRunAId,
        vertexId: 'vertex-sftp',
        destinationKind: DestinationKindENUM.SFTP,
        destinationRef: { remotePath: '/exports/security-sftp.csv', connectorInstanceId: FAKE_CONNECTOR_INSTANCE_ID },
        filename: 'security-sftp.csv',
        mimeType: 'text/csv',
        sizeBytes: '2048',
        checksum: 'd'.repeat(64),
      }),
    );
    sftpArtifactId = sftpRow.runArtifactId;
  });

  afterAll(async () => {
    await ds
      .getRepository(RunArtifact)
      .delete({ flowRunId: flowRunAId })
      .catch(() => undefined);
    await ds
      .getRepository(FlowRun)
      .delete({ flowRunId: flowRunAId })
      .catch(() => undefined);
    await deleteBootstrappedUser(ds, adminA).catch(() => undefined);
    await deleteBootstrappedUser(ds, adminB).catch(() => undefined);
    await deleteSeededOrg(ds, orgAId).catch(() => undefined);
    await deleteSeededOrg(ds, orgBId).catch(() => undefined);
    await app?.close();
  });

  // ── 1. Internal endpoint (runner→svc) auth ─────────────────────────────────

  describe('POST /internal/runs/:flowRunId/artifacts — auth', () => {
    it('accepts a valid bearer + HMAC and returns created rows', async () => {
      const path = `/internal/runs/${flowRunAId}/artifacts`;
      const batch = { records: [makeRecord(flowRunAId, 'vertex-happy-path', 'e'.repeat(64), 'happy-path.csv')] };

      const res = await request(httpServer(app))
        .post(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, batch))
        .send(batch)
        .expect(201);

      const body = jsonBody<{ artifacts: { runArtifactId: string; vertexId: string; destinationKind: string }[] }>(res);
      expect(body.artifacts).toHaveLength(1);
      expect(body.artifacts[0].vertexId).toBe('vertex-happy-path');
      expect(body.artifacts[0].destinationKind).toBe(DestinationKindENUM.S3);
      expect(typeof body.artifacts[0].runArtifactId).toBe('string');
    });

    it('401 with missing bearer', async () => {
      const path = `/internal/runs/${flowRunAId}/artifacts`;
      const batch = { records: [makeRecord(flowRunAId, 'vertex-no-bearer', 'f'.repeat(64), 'no-bearer.csv')] };
      await request(httpServer(app)).post(path).send(batch).expect(401);
    });

    it('401 with an invalid bearer', async () => {
      const path = `/internal/runs/${flowRunAId}/artifacts`;
      const batch = { records: [makeRecord(flowRunAId, 'vertex-bad-bearer', '1'.repeat(64), 'bad-bearer.csv')] };
      await request(httpServer(app))
        .post(path)
        .set('Authorization', 'Bearer wrong-internal-token')
        .set(internalHmacHeaders('wrong-internal-token', 'POST', path, batch))
        .send(batch)
        .expect(401);
    });
  });

  // ── 2. Public routes require auth ──────────────────────────────────────────

  describe('401 for unauthenticated public routes', () => {
    it('GET list without Authorization → 401', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/runs/${flowRunAId}/artifacts`).expect(401);
    });

    it('GET single without Authorization → 401', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/artifacts/${s3ArtifactId}`).expect(401);
    });

    it('DELETE without Authorization → 401', async () => {
      await request(httpServer(app)).delete(`/organizations/${orgAId}/artifacts/${s3ArtifactId}`).expect(401);
    });
  });

  // ── 3. Happy-path list/get (must run before the delete tests below) ───────

  describe('GET routes — happy path', () => {
    it('lists artifacts for a run with a signedUrl field on every row', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/runs/${flowRunAId}/artifacts`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(200);

      const body = jsonBody<RunArtifactResponseDTO[]>(res);
      const row = body.find((r) => r.runArtifactId === s3ArtifactId);
      expect(row).toBeDefined();
      // Fake connectorInstanceId → creds resolution fails gracefully → null.
      // Real signing behavior (a non-null signed URL for resolvable creds) is
      // covered by signed-url.service.spec.ts.
      expect(row).toHaveProperty('signedUrl');
    });

    it('gets a single artifact and re-mints on each call (two calls both succeed with the same row)', async () => {
      const path = `/organizations/${orgAId}/artifacts/${s3ArtifactId}`;

      const first = await request(httpServer(app)).get(path).set('Authorization', `Bearer ${adminA.accessToken}`).expect(200);
      const second = await request(httpServer(app)).get(path).set('Authorization', `Bearer ${adminA.accessToken}`).expect(200);

      const firstBody = jsonBody<RunArtifactResponseDTO>(first);
      const secondBody = jsonBody<RunArtifactResponseDTO>(second);
      expect(firstBody.runArtifactId).toBe(s3ArtifactId);
      expect(secondBody.runArtifactId).toBe(s3ArtifactId);
      expect(firstBody.destinationKind).toBe(DestinationKindENUM.S3);
    });

    it('404 for an unknown artifact id', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/artifacts/00000000-0000-4000-8000-000000000099`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(404);
    });
  });

  // ── 4. Cross-org isolation ──────────────────────────────────────────────────

  describe('cross-org isolation (404 per RBAC convention — never leaks existence)', () => {
    it("GET single: org B caller requesting org A's artifact id via org B's path → 404", async () => {
      await request(httpServer(app)).get(`/organizations/${orgBId}/artifacts/${s3ArtifactId}`).set('Authorization', `Bearer ${adminB.accessToken}`).expect(404);
    });

    it("DELETE: org B caller targeting org A's artifact id via org B's path → 404 (not deleted)", async () => {
      await request(httpServer(app)).delete(`/organizations/${orgBId}/artifacts/${s3ArtifactId}`).set('Authorization', `Bearer ${adminB.accessToken}`).expect(404);

      // Confirm the row was NOT deleted by the failed cross-org attempt.
      const stillThere = await ds.getRepository(RunArtifact).findOne({ where: { runArtifactId: s3ArtifactId } });
      expect(stillThere).not.toBeNull();
    });

    it("GET list: org A's flowRunId requested via org B's path returns an empty array, not a 404", async () => {
      // listForRun scopes by {organizationId, flowRunId} — a cross-org flowRunId
      // simply matches zero rows (an empty list is a valid response), unlike
      // getOne/deleteOne which throw NotFoundException for an unmatched id.
      const res = await request(httpServer(app)).get(`/organizations/${orgBId}/runs/${flowRunAId}/artifacts`).set('Authorization', `Bearer ${adminB.accessToken}`).expect(200);
      expect(jsonBody<RunArtifactResponseDTO[]>(res)).toEqual([]);
    });
  });

  // ── 5. DELETE — must run last (mutates the fixture rows) ───────────────────

  describe('DELETE /organizations/:orgId/artifacts/:id', () => {
    it('405 for an SFTP row — customer-owned destination, not deletable via the platform', async () => {
      await request(httpServer(app)).delete(`/organizations/${orgAId}/artifacts/${sftpArtifactId}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(405);

      // Row must still exist — a 405 must not have deleted it.
      const stillThere = await ds.getRepository(RunArtifact).findOne({ where: { runArtifactId: sftpArtifactId } });
      expect(stillThere).not.toBeNull();
    });

    it('204 for an S3 row — deletes the metadata row (creds resolution gracefully no-ops the S3 call)', async () => {
      await request(httpServer(app)).delete(`/organizations/${orgAId}/artifacts/${s3ArtifactId}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(204);

      const gone = await ds.getRepository(RunArtifact).findOne({ where: { runArtifactId: s3ArtifactId } });
      expect(gone).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// Real-DB regression guard: PATTERN-IDEMPOTENT (commit a721936)
//
// Prior fix attempt added a UNIQUE partial index for INSERT…ON CONFLICT
// idempotency, but run_artifacts is PARTITION BY RANGE ("createdAt") and
// Postgres (error 42P10) rejects a UNIQUE index that excludes the partition
// key. The shipped fix replaces that with a NON-UNIQUE ix_run_artifact_dedupe
// index plus application-level dedup in RunArtifactService.createBatch.
//
// These tests exercise the REAL Postgres path — no mocks — to ensure:
//   1. The first POST inserts rows without 42P10.
//   2. A second identical POST returns the same row IDs with no duplicates.
// ---------------------------------------------------------------------------
describe('POST /internal/runs/:flowRunId/artifacts — idempotent dedup (real DB)', () => {
  let app: INestApplication;
  let ds: DataSource;

  let orgId: string;
  let flowId: string;
  let flowRunId: string;

  beforeAll(async () => {
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();
    ds = app.get(DataSource);

    // Seed org + flow + a RUNNING FlowRun fixture.
    const { org, flow } = await seedOrgAndFlow(ds);
    orgId = org.organizationId;
    flowId = flow.flowId;

    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: flow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    flowRunId = run.flowRunId;
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId).catch(() => {
      /* best-effort */
    });
    await app?.close();
  });

  it('first POST creates rows — no 42P10 on the real insert path', async () => {
    const path = `/internal/runs/${flowRunId}/artifacts`;
    const batch = {
      records: [makeRecord(flowRunId, 'vertex-a', 'a'.repeat(64), 'file-a.csv'), makeRecord(flowRunId, 'vertex-b', 'b'.repeat(64), 'file-b.csv')],
    };

    const res = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, batch))
      .send(batch)
      .expect(201);

    const body = jsonBody<{ artifacts: { runArtifactId: string }[] }>(res);
    expect(Array.isArray(body.artifacts)).toBe(true);
    expect(body.artifacts).toHaveLength(2);
    for (const artifact of body.artifacts) {
      expect(typeof artifact.runArtifactId).toBe('string');
      expect(artifact.runArtifactId.length).toBeGreaterThan(0);
    }
  });

  it('idempotent double-POST: same batch returns same rowIds; no duplicate DB rows', async () => {
    const path = `/internal/runs/${flowRunId}/artifacts`;
    const batch = {
      records: [makeRecord(flowRunId, 'vertex-a', 'a'.repeat(64), 'file-a.csv'), makeRecord(flowRunId, 'vertex-b', 'b'.repeat(64), 'file-b.csv')],
    };

    // First POST — establishes the rows
    const res1 = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, batch))
      .send(batch)
      .expect(201);

    const body1 = jsonBody<{ artifacts: { runArtifactId: string }[] }>(res1);
    const ids1 = new Set(body1.artifacts.map((a) => a.runArtifactId));
    expect(ids1.size).toBe(2);

    // Second POST — identical batch, must be idempotent
    const res2 = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, batch))
      .send(batch)
      .expect(201);

    const body2 = jsonBody<{ artifacts: { runArtifactId: string }[] }>(res2);
    const ids2 = new Set(body2.artifacts.map((a) => a.runArtifactId));

    // Returned IDs must match the first response — same rows, not new ones
    expect(ids2).toEqual(ids1);

    // Query the DB directly to assert no duplicate rows were inserted
    const allRows = await ds.getRepository(RunArtifact).find({
      where: { flowRunId, organizationId: orgId },
      select: { runArtifactId: true, vertexId: true, checksum: true, filename: true },
    });
    // Filter out any sentinel rows (vertexId='run') that may exist from other
    // services; only count the two records we submitted.
    const ourRows = allRows.filter((r) => r.vertexId === 'vertex-a' || r.vertexId === 'vertex-b');
    expect(ourRows).toHaveLength(2);
  });
});
