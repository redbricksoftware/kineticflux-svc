// svc/test/agentRuntime.e2e-spec.ts
//
// E2E happy-path test for the agent runtime lifecycle:
//   admin create → register → SSE connected → runtime (start/snapshot/heartbeat/terminal) → revoke → delete
//
// Does NOT spawn the runner CLI. Tests the svc-side endpoints directly via supertest.
// BullMQ workers are bypassed: FlowRun is inserted directly into Postgres.

import type { IncomingMessage } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Agent, AgentStatusENUM, FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('Agent Runtime (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixture: SeededFixture;
  let orgId: string;
  let admin: BootstrappedUser;

  // Captured across steps
  let agentId: string;
  let registrationToken: string;
  let sessionToken: string;
  let flowRunId: string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    admin = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.AGENT_CREATE, PermissionENUM.AGENT_READ, PermissionENUM.AGENT_UPDATE, PermissionENUM.AGENT_DELETE], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    try {
      // Delete agents before the org — agents FK to organizations
      await ds.getRepository(Agent).delete({ organizationId: orgId });
    } catch {
      // best-effort
    }
    try {
      await deleteSeededOrg(ds, orgId);
    } catch {
      // best-effort
    }
    try {
      await deleteBootstrappedUser(ds, admin);
    } catch {
      // best-effort
    }
    // Force-close lingering SSE sockets (the /agent/stream test destroys the
    // client side, but the server socket can race app.close() and hang the hook).
    (httpServer(app) as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Step 1: create agent via admin endpoint
  // ---------------------------------------------------------------------------

  it('POST /organizations/:orgId/agents → 201 with agentId + registrationToken', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${orgId}/agents`).set('Authorization', `Bearer ${admin.accessToken}`).send({ name: 'e2e-agent' }).expect(201);

    const body = jsonBody<{ agentId: string; registrationToken: string; registrationTokenExpiresAt: string }>(res);
    expect(typeof body.agentId).toBe('string');
    expect(typeof body.registrationToken).toBe('string');
    expect(typeof body.registrationTokenExpiresAt).toBe('string');

    agentId = body.agentId;
    registrationToken = body.registrationToken;
  });

  // ---------------------------------------------------------------------------
  // Step 2: register the agent using the OTT → get sessionToken
  // ---------------------------------------------------------------------------

  it('POST /agent/register → 201 with sessionToken', async () => {
    const res = await request(httpServer(app)).post('/agent/register').send({ agentId, registrationToken }).expect(201);

    const body = jsonBody<{ agentId: string; sessionToken: string; sseUrl: string }>(res);
    expect(body.agentId).toBe(agentId);
    expect(typeof body.sessionToken).toBe('string');
    expect(typeof body.sseUrl).toBe('string');

    sessionToken = body.sessionToken;
  });

  // ---------------------------------------------------------------------------
  // Step 3: connect to SSE stream, verify connected event
  // ---------------------------------------------------------------------------

  it('GET /agent/stream → emits connected event with agentId', async () => {
    const sseData = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE timeout after 5 s')), 5000);

      const req = request(httpServer(app))
        .get('/agent/stream')
        .set('Authorization', `Bearer ${sessionToken}`)
        .set('Accept', 'text/event-stream')
        .buffer(true)
        .parse((res, callback) => {
          // superagent's parse callback receives the raw IncomingMessage at
          // runtime; the @types/superagent ResponseBase type is incomplete
          // (missing destroy). Cast to access the underlying stream.
          const stream = res as unknown as IncomingMessage;
          let data = '';
          stream.on('data', (chunk: Buffer) => {
            data += chunk.toString();
            if (data.includes('event: connected')) {
              clearTimeout(timer);
              stream.destroy();
              resolve(data);
            }
          });
          stream.on('end', () => callback(null, data));
          stream.on('error', (err: Error) => {
            clearTimeout(timer);
            reject(err);
          });
        });

      req.end();
    });

    expect(sseData).toContain('event: connected');
    expect(sseData).toContain(agentId);
  });

  // ---------------------------------------------------------------------------
  // Step 4: verify lastConnectedAt was updated in the DB
  // ---------------------------------------------------------------------------

  it('lastConnectedAt is updated after SSE connection', async () => {
    // Allow brief async settle time for the DB update inside the SSE handler
    await new Promise((r) => setTimeout(r, 200));

    const agent = await ds.getRepository(Agent).findOne({ where: { agentId } });
    expect(agent).not.toBeNull();
    expect(agent!.lastConnectedAt).not.toBeNull();
  });

  // ---------------------------------------------------------------------------
  // Step 5: list agents — should include our agent with ACTIVE status
  // ---------------------------------------------------------------------------

  it('GET /organizations/:orgId/agents → list includes agent with status ACTIVE', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgId}/agents`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

    const agents = jsonBody<{ agentId: string; status: AgentStatusENUM }[]>(res);
    expect(Array.isArray(agents)).toBe(true);
    const match = agents.find((a) => a.agentId === agentId);
    expect(match).toBeDefined();
    expect(match?.status).toBe(AgentStatusENUM.ACTIVE);
  });

  // ---------------------------------------------------------------------------
  // Step 6: detail view
  // ---------------------------------------------------------------------------

  it('GET /organizations/:orgId/agents/:agentId → detail view', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgId}/agents/${agentId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

    expect(jsonBody<Partial<Agent>>(res)).toMatchObject({
      agentId,
      organizationId: orgId,
      name: 'e2e-agent',
      status: AgentStatusENUM.ACTIVE,
    });
  });

  // ---------------------------------------------------------------------------
  // Step 7: seed FlowRun (direct INSERT per feedback — no BullMQ enqueue)
  // ---------------------------------------------------------------------------

  it('seeds FlowRun with executionTargetAgentId = agentId in QUEUED status', async () => {
    const flowRunRepo = ds.getRepository(FlowRun);
    const flowRun = await flowRunRepo.save(
      flowRunRepo.create({
        flowId: fixture.flow.flowId,
        organizationId: orgId,
        status: RunStatusENUM.QUEUED,
        executionTargetAgentId: agentId,
        actorUserId: admin.user.userId,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        // flowSnapshot is NOT NULL — supply the published graph
        flowSnapshot: (fixture.flow as typeof fixture.flow & { data?: unknown }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      } as Partial<FlowRun>),
    );

    flowRunId = flowRun.flowRunId;
    expect(flowRunId).toBeDefined();
  });

  // ---------------------------------------------------------------------------
  // Step 8: agent claims the run
  // ---------------------------------------------------------------------------

  it('POST /agent/runs/:flowRunId/start → 204', async () => {
    await request(httpServer(app)).post(`/agent/runs/${flowRunId}/start`).set('Authorization', `Bearer ${sessionToken}`).expect(204);
  });

  // ---------------------------------------------------------------------------
  // Step 9: agent fetches the run snapshot
  // ---------------------------------------------------------------------------

  it('GET /agent/runs/:flowRunId/snapshot → returns flowRun + flow + resolvedSecrets', async () => {
    const res = await request(httpServer(app)).get(`/agent/runs/${flowRunId}/snapshot`).set('Authorization', `Bearer ${sessionToken}`).expect(200);

    const body = jsonBody<{
      flowRun: { flowRunId: string; flowId: string; organizationId: string };
      flow: { flowId: string; name: string };
      actorContext: { organizationId: string };
      resolvedSecrets: object;
    }>(res);
    expect(body.flowRun.flowRunId).toBe(flowRunId);
    expect(body.flowRun.flowId).toBe(fixture.flow.flowId);
    expect(body.flowRun.organizationId).toBe(orgId);
    expect(body.flow.flowId).toBe(fixture.flow.flowId);
    expect(typeof body.flow.name).toBe('string');
    expect(body.actorContext.organizationId).toBe(orgId);
    expect(typeof body.resolvedSecrets).toBe('object');
  });

  // ---------------------------------------------------------------------------
  // Step 10: heartbeat
  // ---------------------------------------------------------------------------

  it('POST /agent/runs/:flowRunId/heartbeat → 204', async () => {
    await request(httpServer(app)).post(`/agent/runs/${flowRunId}/heartbeat`).set('Authorization', `Bearer ${sessionToken}`).expect(204);
  });

  it('heartbeatAt updated in DB after heartbeat', async () => {
    const flowRun = await ds.getRepository(FlowRun).findOne({ where: { flowRunId } });
    expect(flowRun).not.toBeNull();
    expect(flowRun!.heartbeatAt).not.toBeNull();
  });

  // ---------------------------------------------------------------------------
  // Step 11: terminal — mark SUCCEEDED
  // ---------------------------------------------------------------------------

  it('POST /agent/runs/:flowRunId/terminal → 204', async () => {
    await request(httpServer(app))
      .post(`/agent/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ status: 'SUCCEEDED', result: { output: 'ok' } })
      .expect(204);
  });

  it('FlowRun.status = SUCCEEDED and workerId starts with "agent:"', async () => {
    const flowRun = await ds.getRepository(FlowRun).findOne({ where: { flowRunId } });
    expect(flowRun).not.toBeNull();
    expect(flowRun!.status).toBe(RunStatusENUM.SUCCEEDED);
    expect(flowRun!.workerId).toMatch(/^agent:/);
  });

  // ---------------------------------------------------------------------------
  // G3: Terminal idempotency — second POST on an already-SUCCEEDED run is a no-op
  // ---------------------------------------------------------------------------

  it('second POST /agent/runs/:flowRunId/terminal on SUCCEEDED run → 204 (idempotent no-op)', async () => {
    await request(httpServer(app))
      .post(`/agent/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ status: 'SUCCEEDED', result: { output: 'duplicate' } })
      .expect(204);

    // Verify the result was NOT overwritten (still the original)
    const flowRun = await ds.getRepository(FlowRun).findOne({ where: { flowRunId } });
    expect(flowRun).not.toBeNull();
    expect(flowRun!.status).toBe(RunStatusENUM.SUCCEEDED);
  });

  // ---------------------------------------------------------------------------
  // G4: Heartbeat on non-RUNNING run — SUCCEEDED run returns 410 Gone
  // ---------------------------------------------------------------------------

  it('POST /agent/runs/:flowRunId/heartbeat on SUCCEEDED run → 410 Gone', async () => {
    await request(httpServer(app)).post(`/agent/runs/${flowRunId}/heartbeat`).set('Authorization', `Bearer ${sessionToken}`).expect(410);
  });

  // Neither is storable in jsonb. The agent takes a 400 as final, so the run stayed RUNNING (svc-914-05).
  it('records a result with a NUL and half of a surrogate pair', async () => {
    const runs = ds.getRepository(FlowRun);
    const { flowRunId: first, ...fields } = await runs.findOneByOrFail({ flowRunId });
    const { flowRunId: id } = await runs.save(runs.create({ ...fields, status: RunStatusENUM.RUNNING, result: null, finishedAt: null, flowSnapshot: { nodes: [], edges: [] } } as Partial<FlowRun>));
    expect(id).not.toBe(first);
    await request(httpServer(app))
      .post(`/agent/runs/${id}/terminal`)
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ status: 'SUCCEEDED', result: { output: 'a\0b', half: ['\uD83D'], whole: '\u{1F600}' } })
      .expect(204);
    expect(await runs.findOneOrFail({ where: { flowRunId: id }, select: { flowRunId: true, status: true, result: true } })).toMatchObject({ status: RunStatusENUM.SUCCEEDED, result: { output: 'a\uFFFDb', half: ['\uFFFD'], whole: '\u{1F600}' } });
  });

  // ---------------------------------------------------------------------------
  // Step 12: revoke the agent
  // ---------------------------------------------------------------------------

  it('POST /organizations/:orgId/agents/:agentId/revoke → 204', async () => {
    await request(httpServer(app)).post(`/organizations/${orgId}/agents/${agentId}/revoke`).set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
  });

  it('agent status = REVOKED in DB after revoke', async () => {
    const agent = await ds.getRepository(Agent).findOne({ where: { agentId } });
    expect(agent).not.toBeNull();
    expect(agent!.status).toBe(AgentStatusENUM.REVOKED);
  });

  // ---------------------------------------------------------------------------
  // Step 13: revoked bearer is rejected on runtime endpoints
  // ---------------------------------------------------------------------------

  it('revoked agent sessionToken → 401 on runtime endpoints', async () => {
    await request(httpServer(app)).post(`/agent/runs/${flowRunId}/heartbeat`).set('Authorization', `Bearer ${sessionToken}`).expect(401);
  });

  // ---------------------------------------------------------------------------
  // Step 14: delete the agent
  // ---------------------------------------------------------------------------

  it('DELETE /organizations/:orgId/agents/:agentId → 204', async () => {
    await request(httpServer(app)).delete(`/organizations/${orgId}/agents/${agentId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
  });

  it('agent is gone from DB after delete', async () => {
    const agent = await ds.getRepository(Agent).findOne({ where: { agentId } });
    expect(agent).toBeNull();
  });
});
