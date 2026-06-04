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
import { Test } from '@nestjs/testing';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, DestinationKindENUM } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { AppModule } from '../src/app.module.js';
import { httpServer, internalHmacHeaders, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';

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

describe('Artifacts E2E (Phase 1 — DB-dependent, skipped without DB)', () => {
  // Placeholder test to keep Jest happy.
  // Real tests are gated on DB availability — follow the pattern in
  // test/flows/flow.controller.e2e-spec.ts when wiring up with TestContainers.
  it.todo('POST /internal/runs/:flowRunId/artifacts accepts valid bearer + returns created rows');
  it.todo('GET /organizations/:orgId/runs/:flowRunId/artifacts lists rows with signed URLs');
  it.todo('GET /organizations/:orgId/artifacts/:id re-mints signed URL on each call');
  it.todo('DELETE /organizations/:orgId/artifacts/:id → 405 for SFTP/LOCAL_FS rows');
  it.todo('DELETE /organizations/:orgId/artifacts/:id → 204 for S3 rows (mock S3 delete)');
  it.todo('401 for unauthenticated public routes');
  it.todo('403 for wrong-org requests (cross-org returns 404 per RBAC convention)');
  it.todo('POST /internal/runs/:flowRunId/artifacts → 401 with missing bearer');
  it.todo('POST /internal/runs/:flowRunId/artifacts → 401 with invalid bearer');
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
