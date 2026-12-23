// svc/src/agents/controllers/agentRuntime.http.spec.ts
import type { INestApplication } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import type { Server } from 'node:http';
import request from 'supertest';
import { AgentRuntimeController } from './agentRuntime.controller.js';
import { AgentRuntimeService } from '../services/agentRuntime.service.js';
import { AgentSecretsService } from '../services/agentSecrets.service.js';
import { ThrottlerModule } from '@nestjs/throttler';
import { AgentAuthService } from '../services/agentAuth.service.js';

/**
 * The status and body every agent route REALLY answers over HTTP.
 *
 * The runner's `CloudClient` branches on these numbers, and its own tests mock
 * the cloud, so nothing on that side notices when svc answers something else:
 * `resolve-credentials` answered Nest's POST default (201) while the runner
 * accepted only 200, and every agent run with a connector failed
 * (runner-001-01). Change a status here only together with the runner.
 */
describe('AgentRuntimeController over HTTP', () => {
  const RUN_ID = '2b9a1f6e-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
  const CONNECTOR_ID = '6f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f';

  const agentCtx = { agentId: 'agent-1', organizationId: 'org-1', status: AgentStatusENUM.ACTIVE, runsMaxConcurrent: 5 };
  const envelope = { authType: 'API_KEY', creds: { apiKey: 'k' } };

  let app: INestApplication;
  let http: Server;
  const runtime = {
    listAssignedRuns: jest.fn(),
    getSnapshot: jest.fn(),
    claimStart: jest.fn(),
    heartbeat: jest.fn(),
    applyTerminal: jest.fn(),
    budgetCheck: jest.fn(),
    batchCreateArtifacts: jest.fn(),
    resolveCredentials: jest.fn(),
    batchLog: jest.fn(),
  };

  // What it does itself is in test/agentSecrets.e2e-spec.ts.
  const secrets = { deliver: () => Promise.resolve({ enc: 'e', ciphertext: 'c' }), connectionCredentials: (...[, , , , , read]: [string, unknown, string, unknown, string, () => Promise<unknown>]) => read() };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
      controllers: [AgentRuntimeController],
      providers: [
        { provide: AgentRuntimeService, useValue: runtime },
        { provide: AgentSecretsService, useValue: secrets },
        { provide: AgentAuthService, useValue: { verifyBearer: (token: string) => Promise.resolve({ ...agentCtx, agentId: token === 't' ? 'agent-1' : token }) } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    http = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    runtime.listAssignedRuns.mockReset().mockResolvedValue({ items: [] });
    runtime.getSnapshot.mockReset().mockResolvedValue({ flow: {} });
    runtime.claimStart.mockReset().mockResolvedValue(undefined);
    runtime.heartbeat.mockReset().mockResolvedValue({ cancelRequested: false });
    runtime.applyTerminal.mockReset().mockResolvedValue(undefined);
    runtime.budgetCheck.mockReset().mockResolvedValue({ canProceed: true });
    runtime.batchCreateArtifacts.mockReset().mockResolvedValue([{ runArtifactId: 'art-1' }]);
    runtime.resolveCredentials.mockReset().mockResolvedValue(envelope);
    runtime.batchLog.mockReset().mockResolvedValue(undefined);
  });

  const post = (path: string, body?: object) => request(http).post(`/agent/runs/${RUN_ID}/${path}`).set('Authorization', 'Bearer t').send(body);
  const get = (path: string) => request(http).get(`/agent/runs/${path}`).set('Authorization', 'Bearer t');

  it('POST resolve-credentials answers 200 with the bare envelope (it reads, it creates nothing)', async () => {
    const res = await post('resolve-credentials', { connectorInstanceId: CONNECTOR_ID });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(envelope);
    expect(runtime.resolveCredentials).toHaveBeenCalledWith(RUN_ID, agentCtx, CONNECTOR_ID);
  });

  it('GET routes answer 200', async () => {
    expect((await get('assigned')).status).toBe(200);
    expect((await get(`${RUN_ID}/snapshot`)).status).toBe(200);
    const budget = await get(`${RUN_ID}/budget-check`);
    expect(budget.status).toBe(200);
    expect(budget.body).toEqual({ canProceed: true });
  });

  it('start, heartbeat, terminal and log answer 204', async () => {
    expect((await post('start', { runnerVersion: '1.0.0' })).status).toBe(204);
    expect((await post('heartbeat')).status).toBe(204);
    expect((await post('terminal', { status: 'SUCCEEDED' })).status).toBe(204);
    expect((await post('log', { entries: [{ vertexId: 'v1', level: 'info', message: 'hi' }] })).status).toBe(204);
  });

  // An agent from before 2026-12 takes the 200 as a failed beat and goes on. (svc-003-04)
  it('heartbeat answers 200 { cancelRequested: true } once the user asked to cancel', async () => {
    runtime.heartbeat.mockResolvedValue({ cancelRequested: true });
    const res = await post('heartbeat');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cancelRequested: true });
  });

  // By the agent, not by the address, which others may share. (svc-001-04, svc-998-06)
  it.each([
    ['secrets', 120, { attempt: 1, nonce: 'n'.repeat(22), replyKey: 'k'.repeat(43), signature: 's'.repeat(86) }, 200],
    ['heartbeat', 1_200, undefined, 204],
  ] as const)('%s answers 429 after %i requests of one agent within a minute, with the time to wait', async (path, limit, body, ok) => {
    const as = (agent: string) => request(http).post(`/agent/runs/${RUN_ID}/${path}`).set('Authorization', `Bearer ${agent}`).send(body);
    const statuses = new Set<number>();
    for (let i = 0; i < limit; i++) statuses.add((await as('busy')).status);
    expect([...statuses]).toEqual([ok]);
    const res = await as('busy');
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect((await as('quiet')).status).toBe(ok);
  });

  it('POST artifacts answers 201 with { artifacts }', async () => {
    const res = await post('artifacts', {
      records: [
        {
          flowRunId: RUN_ID,
          vertexId: 'v1',
          destinationKind: 'S3',
          destinationRef: { bucketKey: 'k', bucket: 'b', region: 'us-east-1' },
          destination: { kind: 'S3', connectorInstanceId: CONNECTOR_ID, bucketKey: 'k' },
          filename: 'a.txt',
          mimeType: 'text/plain',
          sizeBytes: 1,
          checksum: 'a'.repeat(64),
        },
      ],
    });
    expect(res.body).toEqual({ artifacts: [{ runArtifactId: 'art-1' }] });
    expect(res.status).toBe(201);
  });
});
