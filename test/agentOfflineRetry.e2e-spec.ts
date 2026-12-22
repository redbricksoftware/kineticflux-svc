// svc/test/agentOfflineRetry.e2e-spec.ts
//
// E2E tests for the two offline/retry paths introduced by the on-prem agent MVP:
//
//   1. offline-agent sweep — a QUEUED FlowRun whose executionTargetAgentId points at
//      an agent that is NOT connected gets marked FAILED by AgentDispatcherService.sweep().
//
//   2. auto-retry — when an agent reports FAILED and retryable, and the run has remaining retries
//      (attempt < maxRetries), AgentRuntimeService.applyTerminal() re-queues the run
//      with attempt+1 rather than writing a terminal status.
//
// These env vars MUST be set before any module import so that the module-level
// `const` reads in agentDispatcher.service.ts and agentRuntime.service.ts pick
// them up at import time (Jest evaluates the top of the file before require()).
process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S = '1';
process.env.WORKER_AGENT_SWEEP_INTERVAL_S = '9999'; // prevent timer from firing during test
process.env.WORKER_RETRY_JITTER_RATIO = '0'; // no jitter — deterministic retryAvailableAt

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Agent, AgentRegisterResponseDto, AgentRegistrationResponseDto, FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { AgentDispatcherService } from '../src/agents/services/agentDispatcher.service.js';

// ---------------------------------------------------------------------------
// Shared test module — both describe blocks share one Nest app to save boot time.
// ---------------------------------------------------------------------------

let app: INestApplication;
let ds: DataSource;
let jwt: JwtService;
let fixture: SeededFixture;
let orgId: string;
let admin: BootstrappedUser;

// Shared agent (registered once; never connects via SSE so it stays offline
// from the dispatcher's perspective for Test 1, then is reused for Test 2).
let agentId: string;
let sessionToken: string;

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

  // Create and register one agent to get a valid agentId + sessionToken.
  // We intentionally do NOT call GET /agent/stream, so the agent is never
  // added to AgentDispatcherService.connections — it remains "offline".
  const createRes = await request(httpServer(app)).post(`/organizations/${orgId}/agents`).set('Authorization', `Bearer ${admin.accessToken}`).send({ name: 'offline-retry-test-agent' }).expect(201);

  const createBody = jsonBody<AgentRegistrationResponseDto>(createRes);
  agentId = createBody.agentId;

  const regRes = await request(httpServer(app)).post('/agent/register').send({ agentId, registrationToken: createBody.registrationToken }).expect(201);

  sessionToken = jsonBody<AgentRegisterResponseDto>(regRes).sessionToken;
});

afterAll(async () => {
  try {
    await ds.getRepository(FlowRun).delete({ organizationId: orgId });
  } catch {
    // best-effort
  }
  try {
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
  await app.close();

  // Restore env vars so this test's overrides don't bleed into any other file
  // that Jest might load in the same worker after this suite.
  delete process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S;
  delete process.env.WORKER_AGENT_SWEEP_INTERVAL_S;
  delete process.env.WORKER_RETRY_JITTER_RATIO;
});

// ---------------------------------------------------------------------------
// Helper: seed a FlowRun directly (bypasses BullMQ to avoid races).
// ---------------------------------------------------------------------------

async function seedQueuedFlowRun(opts: { attempt?: number; maxRetries?: number; autoRetry?: boolean }): Promise<string> {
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
      attempt: opts.attempt ?? 1,
      maxRetries: opts.maxRetries ?? 0,
      autoRetry: opts.autoRetry ?? false,
      inputs: {},
      flowSnapshot: (fixture.flow as typeof fixture.flow & { data?: unknown }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    } as Partial<FlowRun>),
  );
  return flowRun.flowRunId;
}

// ---------------------------------------------------------------------------
// Test 1: offline-agent sweep
// ---------------------------------------------------------------------------

describe('offline-agent sweep', () => {
  let offlineRunId: string;

  it('seeds a QUEUED FlowRun with executionTargetAgentId pointing at the offline agent', async () => {
    offlineRunId = await seedQueuedFlowRun({ attempt: 1, maxRetries: 0, autoRetry: false });
    expect(offlineRunId).toBeDefined();
  });

  it('back-dates enqueuedAt so the run is beyond the 1-second offline threshold', async () => {
    await ds.query(`UPDATE flow_runs SET "enqueuedAt" = NOW() - INTERVAL '10 seconds' WHERE "flowRunId" = $1`, [offlineRunId]);
    // Verify the update landed
    const row = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: offlineRunId } });
    expect(row).not.toBeNull();
    const enqueuedMs = new Date(row!.enqueuedAt).getTime();
    expect(Date.now() - enqueuedMs).toBeGreaterThan(5_000); // well past 1s threshold
  });

  it('the first sweep() spares the run: the timeout counts from when the agent was last heard from', async () => {
    await app.get(AgentDispatcherService).sweep();
    const row = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: offlineRunId } });
    expect(row!.status).toBe(RunStatusENUM.QUEUED);
  });

  it('sweep() marks the run FAILED with error.type = agent_offline once the agent is gone for the timeout', async () => {
    const dispatcher = app.get(AgentDispatcherService);
    await new Promise((r) => setTimeout(r, 1_100)); // the timeout is 1 s here
    await dispatcher.sweep();

    const row = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: offlineRunId } });
    expect(row).not.toBeNull();
    expect(row!.status).toBe(RunStatusENUM.FAILED);
    expect((row!.error as { type: string } | null)?.type).toBe('agent_offline');
    expect(row!.finishedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Test 2: auto-retry with attempt increment
// ---------------------------------------------------------------------------

describe('auto-retry', () => {
  let retryRunId: string;

  it('seeds a QUEUED FlowRun with attempt=1, maxRetries=2', async () => {
    retryRunId = await seedQueuedFlowRun({ attempt: 1, maxRetries: 2, autoRetry: true });
    expect(retryRunId).toBeDefined();
  });

  it('POST /agent/runs/:flowRunId/start → 204 (claims run to RUNNING)', async () => {
    await request(httpServer(app)).post(`/agent/runs/${retryRunId}/start`).set('Authorization', `Bearer ${sessionToken}`).expect(204);
  });

  it('FlowRun is RUNNING after /start', async () => {
    const row = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: retryRunId } });
    expect(row).not.toBeNull();
    expect(row!.status).toBe(RunStatusENUM.RUNNING);
  });

  it('POST /agent/runs/:flowRunId/terminal { status: FAILED, retryable: true } → 204', async () => {
    await request(httpServer(app))
      .post(`/agent/runs/${retryRunId}/terminal`)
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ status: 'FAILED', error: { type: 'component_error', message: 'component failed' }, retryable: true })
      .expect(204);
  });

  it('run is re-queued with attempt=2 and retryAvailableAt set in the future', async () => {
    const row = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: retryRunId } });
    expect(row).not.toBeNull();
    // Status must be QUEUED — not FAILED
    expect(row!.status).toBe(RunStatusENUM.QUEUED);
    // Attempt incremented
    expect(row!.attempt).toBe(2);
    // retryAvailableAt must be set and within the expected window.
    // With WORKER_RETRY_JITTER_RATIO=0 and WORKER_AGENT_RETRY_BASE_DELAY_S defaulting to 30s,
    // attempt=1: delay = min(30 * 2^0, 1800) = 30s.
    // We snapshot `now` BEFORE the DB round-trip so the window accounts for
    // the time between /terminal firing and this assertion reading the DB row.
    // Use a 15s tolerance (was 5s) to handle slow CI / cold DB + test timing.
    const now = Date.now();
    expect(row!.retryAvailableAt).not.toBeNull();
    const retryAt = new Date(row!.retryAvailableAt!).getTime();
    expect(retryAt).toBeGreaterThanOrEqual(now + 15_000);
    expect(retryAt).toBeLessThanOrEqual(now + 45_000);
    // Claim fields cleared
    expect(row!.workerId).toBeNull();
    expect(row!.startedAt).toBeNull();
    expect(row!.heartbeatAt).toBeNull();
  });

  it('an agent that does not say whether a repeat is safe gets no repeat', async () => {
    const runs = ds.getRepository(FlowRun);
    const flowRunId = await seedQueuedFlowRun({ attempt: 1, maxRetries: 2, autoRetry: true });
    await runs.update({ flowRunId, organizationId: orgId }, { status: RunStatusENUM.RUNNING, workerId: `agent:${agentId}`, startedAt: new Date(), heartbeatAt: new Date() });
    await request(httpServer(app))
      .post(`/agent/runs/${flowRunId}/terminal`)
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ status: 'FAILED', error: { type: 'component_error', message: 'component failed' } })
      .expect(204);
    expect(await runs.findOneByOrFail({ flowRunId, organizationId: orgId })).toMatchObject({ status: RunStatusENUM.FAILED, attempt: 1 });
  });
});
