// svc/test/agentArtifactsAndLog.e2e-spec.ts
//
// E2E tests for the three Wave-4.1b agent endpoints:
//   POST /agent/runs/:flowRunId/artifacts        — agent artifact batch upload
//   POST /agent/runs/:flowRunId/resolve-credentials — connector credential resolution
//   POST /agent/runs/:flowRunId/log              — component log delivery
//
// Uses the real Postgres test DB. Redis AGENT_STREAM_REDIS_CLIENT is mocked
// via module override (XADD is fire-and-forget so we just verify endpoint returns).
//
// Security assertions:
//   - Unauthenticated calls → 401
//   - Run from wrong agent (different org) → 404 (ownership check)
//   - resolve-credentials for a connectorInstanceId NOT in the run graph → 403

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import {
  Agent,
  FlowRun,
  PermissionENUM,
  RoleENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  DestinationKindENUM,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AGENT_STREAM_REDIS_CLIENT } from '../src/agents/services/agentRuntime.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Fake S3 connector instance UUID (valid v4 UUID used as a placeholder)
const FAKE_CONNECTOR_INSTANCE_ID = 'a0b1c2d3-e4f5-4678-9abc-0d1e2f3a4b5c';

/** Minimal valid CreateRunArtifactDTO body for an S3 artifact (Phase 1 supported). */
function makeFakeArtifactRecord(flowRunId: string, vertexId = 'vertex-1') {
  return {
    flowRunId,
    vertexId,
    destinationKind: DestinationKindENUM.S3,
    destinationRef: {
      bucketKey: 'exports/run-1/output.csv',
      bucket: 'acme-kf',
      region: 'us-east-1',
      connectorInstanceId: FAKE_CONNECTOR_INSTANCE_ID,
    },
    destination: {
      kind: 'S3',
      connectorInstanceId: FAKE_CONNECTOR_INSTANCE_ID,
      bucketKey: 'exports/run-1/output.csv',
    },
    filename: 'test.csv',
    mimeType: 'text/csv',
    sizeBytes: 1024,
    checksum: 'a'.repeat(64),
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Agent Artifacts, Credentials & Log (Wave 4.1b) (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  // Mock Redis for stream writes — overridden via module override
  const mockStreamRedis = { xadd: jest.fn().mockResolvedValue('1-0') };

  // Primary org / agent / run
  let fixture: SeededFixture;
  let orgId: string;
  let admin: BootstrappedUser;
  let agentId: string;
  let sessionToken: string;
  let flowRunId: string;

  // Second org / agent — used to verify cross-agent (cross-org) ownership rejection
  let fixture2: SeededFixture;
  let admin2: BootstrappedUser;
  let otherSessionToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Override the Redis stream client so tests don't need a real Redis
      .overrideProvider(AGENT_STREAM_REDIS_CLIENT)
      .useValue(mockStreamRedis)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    // ---- Primary org, agent, and run ----
    fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    admin = await bootstrapTestUser(
      ds,
      orgId,
      jwt,
      [PermissionENUM.AGENT_CREATE, PermissionENUM.AGENT_READ, PermissionENUM.AGENT_UPDATE, PermissionENUM.AGENT_DELETE],
      RoleENUM.ADMIN,
    );

    const createRes = await request(httpServer(app))
      .post(`/organizations/${orgId}/agents`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ name: 'e2e-wave41b-primary' })
      .expect(201);
    const createBody = jsonBody<{ agentId: string; registrationToken: string }>(createRes);
    agentId = createBody.agentId;

    const regRes = await request(httpServer(app))
      .post('/agent/register')
      .send({ agentId, registrationToken: createBody.registrationToken })
      .expect(201);
    sessionToken = jsonBody<{ sessionToken: string }>(regRes).sessionToken;
    expect(sessionToken).toBeTruthy();

    // ---- Second org / agent (for cross-org ownership tests) ----
    fixture2 = await seedOrgAndFlow(ds);
    const orgId2 = fixture2.org.organizationId;

    admin2 = await bootstrapTestUser(
      ds,
      orgId2,
      jwt,
      [PermissionENUM.AGENT_CREATE, PermissionENUM.AGENT_READ, PermissionENUM.AGENT_UPDATE, PermissionENUM.AGENT_DELETE],
      RoleENUM.ADMIN,
    );

    const create2Res = await request(httpServer(app))
      .post(`/organizations/${orgId2}/agents`)
      .set('Authorization', `Bearer ${admin2.accessToken}`)
      .send({ name: 'e2e-wave41b-other' })
      .expect(201);
    const create2Body = jsonBody<{ agentId: string; registrationToken: string }>(create2Res);
    const otherAgentId = create2Body.agentId;

    const reg2Res = await request(httpServer(app))
      .post('/agent/register')
      .send({ agentId: otherAgentId, registrationToken: create2Body.registrationToken })
      .expect(201);
    otherSessionToken = jsonBody<{ sessionToken: string }>(reg2Res).sessionToken;
    expect(otherSessionToken).toBeTruthy();

    // ---- Seed a FlowRun assigned to agentId (RUNNING) ----
    const flowRunRepo = ds.getRepository(FlowRun);
    const flowRun = await flowRunRepo.save(
      flowRunRepo.create({
        flowId: fixture.flow.flowId,
        organizationId: orgId,
        status: RunStatusENUM.RUNNING,
        executionTargetAgentId: agentId,
        actorUserId: admin.user.userId,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        workerId: `agent:${agentId}`,
        startedAt: new Date(),
        flowSnapshot:
          (fixture.flow as typeof fixture.flow & { data?: unknown }).data ??
          { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      } as Partial<FlowRun>),
    );
    flowRunId = flowRun.flowRunId;
  });

  afterAll(async () => {
    // Best-effort cleanup
    try { await ds.getRepository(RunArtifact).delete({ flowRunId }); } catch { /* ignore */ }
    try { await ds.getRepository(Agent).delete({ organizationId: orgId }); } catch { /* ignore */ }
    try { await ds.getRepository(Agent).delete({ organizationId: fixture2.org.organizationId }); } catch { /* ignore */ }
    try { await deleteSeededOrg(ds, orgId); } catch { /* ignore */ }
    try { await deleteSeededOrg(ds, fixture2.org.organizationId); } catch { /* ignore */ }
    try { await deleteBootstrappedUser(ds, admin); } catch { /* ignore */ }
    try { await deleteBootstrappedUser(ds, admin2); } catch { /* ignore */ }
    (httpServer(app) as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Endpoint 1: POST /agent/runs/:flowRunId/artifacts
  // ---------------------------------------------------------------------------

  describe('POST /agent/runs/:flowRunId/artifacts', () => {
    it('201 — creates artifact records and returns them', async () => {
      const body = { records: [makeFakeArtifactRecord(flowRunId)] };

      const res = await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/artifacts`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send(body)
        .expect(201);

      const result = jsonBody<{ artifacts: { runArtifactId: string; flowRunId: string }[] }>(res);
      expect(Array.isArray(result.artifacts)).toBe(true);
      expect(result.artifacts).toHaveLength(1);
      expect(result.artifacts[0].flowRunId).toBe(flowRunId);
      expect(typeof result.artifacts[0].runArtifactId).toBe('string');
    });

    it('401 — missing bearer token', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/artifacts`)
        .send({ records: [makeFakeArtifactRecord(flowRunId)] })
        .expect(401);
    });

    it('404 — run belongs to a different org\'s agent (cross-org ownership rejection)', async () => {
      // otherSessionToken belongs to an agent in org2; the run is in org1
      const body = { records: [makeFakeArtifactRecord(flowRunId)] };

      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/artifacts`)
        .set('Authorization', `Bearer ${otherSessionToken}`)
        .send(body)
        .expect(404);
    });

    it('400 — empty records array is rejected', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/artifacts`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ records: [] })
        .expect(400);
    });

    it('400 — body missing records field', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/artifacts`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({})
        .expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Endpoint 2: POST /agent/runs/:flowRunId/resolve-credentials
  // ---------------------------------------------------------------------------

  describe('POST /agent/runs/:flowRunId/resolve-credentials', () => {
    it('403 — connectorInstanceId not referenced by the run graph (no CONNECTOR_INSTANCE vertices)', async () => {
      // The seeded flow graph has only `{ componentId: "echo" }` nodes with no
      // UUID connector instance values. Any UUID we supply should be rejected with
      // 403 (not 404) — the run exists and belongs to this agent, but the
      // connectorInstanceId is not in the run's graph, so the reference gate fires.
      const foreignId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'; // valid UUID v4

      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/resolve-credentials`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ connectorInstanceId: foreignId })
        .expect(403);
    });

    it('401 — missing bearer token', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/resolve-credentials`)
        .send({ connectorInstanceId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' })
        .expect(401);
    });

    it('404 — run belongs to a different org\'s agent', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/resolve-credentials`)
        .set('Authorization', `Bearer ${otherSessionToken}`)
        .send({ connectorInstanceId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' })
        .expect(404);
    });

    it('400 — connectorInstanceId missing from body', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/resolve-credentials`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({})
        .expect(400);
    });

    it('400 — connectorInstanceId is not a UUID', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/resolve-credentials`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ connectorInstanceId: 'not-a-uuid' })
        .expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Endpoint 3: POST /agent/runs/:flowRunId/log
  // ---------------------------------------------------------------------------

  describe('POST /agent/runs/:flowRunId/log', () => {
    it('204 — publishes log entries to the stream', async () => {
      mockStreamRedis.xadd.mockClear();

      const body = {
        entries: [
          { vertexId: 'vertex-1', level: 'info', message: 'hello from agent' },
          { vertexId: 'vertex-2', level: 'warn', message: 'something slow' },
        ],
      };

      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/log`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send(body)
        .expect(204);

      // Allow micro-task queue to drain (fire-and-forget XADDs are void)
      await new Promise((r) => setImmediate(r));

      expect(mockStreamRedis.xadd).toHaveBeenCalledTimes(2);

      // Verify the first XADD has the right stream key and log event shape
      const xaddArgs = mockStreamRedis.xadd.mock.calls[0] as string[];
      expect(xaddArgs[0]).toMatch(/kf:run-events/);
      const eventJson = xaddArgs[xaddArgs.length - 1];
      const event = JSON.parse(eventJson) as { type: string; runId: string; vertexId: string; level: string; message: string };
      expect(event.type).toBe('log');
      expect(event.runId).toBe(flowRunId);
      expect(event.vertexId).toBe('vertex-1');
      expect(event.level).toBe('info');
      expect(event.message).toBe('hello from agent');
    });

    it('401 — missing bearer token', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/log`)
        .send({ entries: [{ vertexId: 'v1', level: 'info', message: 'x' }] })
        .expect(401);
    });

    it('404 — run belongs to a different org\'s agent', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/log`)
        .set('Authorization', `Bearer ${otherSessionToken}`)
        .send({ entries: [{ vertexId: 'v1', level: 'info', message: 'x' }] })
        .expect(404);
    });

    it('400 — empty entries array is rejected', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/log`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ entries: [] })
        .expect(400);
    });

    it('400 — invalid level value', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/log`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ entries: [{ vertexId: 'v1', level: 'critical', message: 'x' }] })
        .expect(400);
    });

    it('400 — missing message field', async () => {
      await request(httpServer(app))
        .post(`/agent/runs/${flowRunId}/log`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ entries: [{ vertexId: 'v1', level: 'info' }] })
        .expect(400);
    });
  });
});
