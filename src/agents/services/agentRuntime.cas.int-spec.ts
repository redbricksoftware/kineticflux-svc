import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { GoneException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, type RunTerminalDto } from '@kineticflux/shared-dto';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { AgentRuntimeService } from './agentRuntime.service.js';
import type { AgentContext } from './agentAuth.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { BudgetGate } from '../../budget/services/budgetGate.service.js';
import type { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import type { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import type { Redis } from 'ioredis';

/**
 * Real-Postgres proofs for the compare-and-swap semantics the mocked unit specs
 * can only assert on the *criteria object* (a mock returns whatever affected
 * count it is told, so it cannot demonstrate that the WHERE actually narrows to
 * the right row). These drive the CAS against a real `flow_runs` row:
 *
 *  - F1: applyTerminal's retry re-queue must guard the EXACT prior state
 *    (status=RUNNING + observed attempt + this agent's workerId), so a
 *    duplicate/late terminal POST cannot re-queue a QUEUED or re-dispatched row
 *    (double run.retrying / double side effects).
 *  - F4: heartbeat must be a writer CAS whose affected-count IS the liveness
 *    decision, so replica lag cannot 410 a live run and a terminal run cannot
 *    have its heartbeatAt bumped.
 *
 * Run via `npm run test:int`.
 */
describe('AgentRuntimeService CAS (real Postgres)', () => {
  let moduleRef: TestingModule;
  let flowRunWrite: Repository<FlowRun>;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let dataSource: DataSource;

  // executionTargetAgentId is a `uuid` column and the CAS compares against it,
  // so the agent id must be a valid UUID (unlike the mocked unit spec).
  const AGENT_ID = '11111111-1111-1111-1111-111111111111';
  const WORKER_ID = `agent:${AGENT_ID}`;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([FlowRun, Organization, Flow]),
      ],
    }).compile();

    flowRunWrite = moduleRef.get(getRepositoryToken(FlowRun));
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    dataSource = moduleRef.get<DataSource>(getDataSourceToken());
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  interface Seed {
    orgId: string;
    flowId: string;
    flowRunId: string;
  }

  async function seedRun(overrides: Partial<FlowRun>): Promise<Seed> {
    const org = await orgRepo.save(orgRepo.create({ name: 'cas-org', slug: `cas-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'cas-flow', isActive: true }));
    const run = await flowRunWrite.save(
      flowRunWrite.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        executionTargetAgentId: AGENT_ID,
        ...overrides,
      }),
    );
    return { orgId: org.organizationId, flowId: flow.flowId, flowRunId: run.flowRunId };
  }

  async function teardown(seed: Seed): Promise<void> {
    await flowRunWrite.delete({ flowRunId: seed.flowRunId, organizationId: seed.orgId });
    await flowRepo.delete({ flowId: seed.flowId, organizationId: seed.orgId });
    await orgRepo.delete({ organizationId: seed.orgId });
  }

  async function reload(seed: Seed): Promise<FlowRun> {
    const row = await flowRunWrite.findOne({ where: { flowRunId: seed.flowRunId, organizationId: seed.orgId } });
    if (!row) throw new Error('run vanished');
    return row;
  }

  function agentCtx(orgId: string): AgentContext {
    return { agentId: AGENT_ID, organizationId: orgId, status: AgentStatusENUM.ACTIVE, runsMaxConcurrent: 5 };
  }

  /**
   * Build the service against the real writer + DataSource. `readFindOne` backs
   * the READ-REPLICA repo (applyTerminal's top read); default delegates to the
   * real writer so the read reflects current DB state, but a test can inject a
   * STALE snapshot to reproduce replica lag.
   */
  function makeSvc(readFindOne?: (opts: unknown) => Promise<FlowRun | null>): { svc: AgentRuntimeService; emit: jest.Mock } {
    const emit = jest.fn();
    const readRepo = { findOne: jest.fn(readFindOne ?? ((opts: unknown) => flowRunWrite.findOne(opts as Parameters<Repository<FlowRun>['findOne']>[0]))) } as unknown as Repository<FlowRun>;
    const svc = new AgentRuntimeService(
      flowRunWrite,
      readRepo,
      flowRepo,
      dataSource,
      { emit } as unknown as KFEventEmitterV2,
      {} as unknown as BudgetGate,
      {} as unknown as RunArtifactService,
      {} as unknown as ConnectorInstanceInternalService,
      {} as unknown as Redis,
      {} as unknown as PlatformSettingsService,
      { get: () => Promise.resolve(null) } as unknown as Redis,
      new PayloadOffloadService(),
    );
    return { svc, emit };
  }

  const failed: RunTerminalDto = { status: RunStatusENUM.FAILED, error: { type: 'Error', message: 'boom' }, retryable: true };

  // -------------------------------------------------------------------------
  // F1 — retry re-queue CAS
  // -------------------------------------------------------------------------

  it('F1: first FAILED re-queues once; a duplicate POST while the run is QUEUED is a no-op (status=RUNNING CAS)', async () => {
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, attempt: 1, maxRetries: 3, workerId: WORKER_ID, startedAt: new Date(), heartbeatAt: new Date() });
    try {
      const { svc, emit } = makeSvc();

      await svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), failed);

      let row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.QUEUED);
      expect(row.attempt).toBe(2);
      expect(row.workerId).toBeNull();
      expect(row.startedAt).toBeNull();
      expect(row.heartbeatAt).toBeNull();
      expect(row.retryAvailableAt).toBeInstanceOf(Date);
      expect((emit.mock.calls as unknown[][]).filter((c) => c[0] === 'run.retrying')).toHaveLength(1);

      // Duplicate terminal POST while the run sits QUEUED (pre-redispatch). The
      // old `status NOT IN (terminal)` guard matched the QUEUED row and re-queued
      // it again (attempt 3 + a second run.retrying). The status=RUNNING CAS makes
      // it a no-op.
      await expect(svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), failed)).resolves.toBeUndefined();

      row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.QUEUED);
      expect(row.attempt).toBe(2); // NOT 3
      expect((emit.mock.calls as unknown[][]).filter((c) => c[0] === 'run.retrying')).toHaveLength(1); // still exactly one
    } finally {
      await teardown(seed);
    }
  });

  it('F1: a stale-read (replica-lag) duplicate after re-dispatch does NOT re-queue the newer RUNNING attempt (attempt-identity CAS)', async () => {
    // The real row has already been re-dispatched onto attempt 2 (RUNNING). A
    // late duplicate of the attempt-1 terminal POST observes the STALE replica
    // (attempt 1 RUNNING). Its CAS pins status=RUNNING AND attempt=1 AND
    // workerId=agent:<id>, which no longer matches the attempt-2 row → 0 rows.
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, attempt: 2, maxRetries: 3, workerId: WORKER_ID, startedAt: new Date(), heartbeatAt: new Date() });
    try {
      const staleSnapshot = { ...(await reload(seed)), attempt: 1 } as FlowRun; // replica still shows attempt 1
      const { svc, emit } = makeSvc(() => Promise.resolve(staleSnapshot));

      await expect(svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), failed)).resolves.toBeUndefined();

      const row = await reload(seed);
      // Untouched: the in-flight attempt-2 RUNNING row must not be re-queued.
      expect(row.status).toBe(RunStatusENUM.RUNNING);
      expect(row.attempt).toBe(2);
      expect(row.workerId).toBe(WORKER_ID);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      await teardown(seed);
    }
  });

  // The agent sends a report again when the answer to it was lost.
  describe('a report that arrives twice', () => {
    const reports: RunTerminalDto[] = [failed, { ...failed, retryable: false }, { status: RunStatusENUM.TIMED_OUT, retryable: true }, { status: RunStatusENUM.SUCCEEDED, result: {} }];

    it.each(reports)('does not end the run that waits for its last attempt: %j', async (report) => {
      const seed = await seedRun({ status: RunStatusENUM.QUEUED, attempt: 2, maxRetries: 2, workerId: null });
      try {
        const { svc, emit } = makeSvc();
        await svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), report);
        await svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), { ...report, attempt: 1 });
        expect(await reload(seed)).toMatchObject({ status: RunStatusENUM.QUEUED, attempt: 2, finishedAt: null });
        expect(emit).not.toHaveBeenCalled();
      } finally {
        await teardown(seed);
      }
    });

    it.each(reports)('neither ends nor requeues the next attempt, which runs already: %j', async (report) => {
      for (const maxRetries of [2, 3]) {
        const seed = await seedRun({ status: RunStatusENUM.RUNNING, attempt: 2, maxRetries, workerId: WORKER_ID, startedAt: new Date(), heartbeatAt: new Date() });
        try {
          const { svc, emit } = makeSvc();
          await svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), { ...report, attempt: 1 });
          expect(await reload(seed)).toMatchObject({ status: RunStatusENUM.RUNNING, attempt: 2, workerId: WORKER_ID });
          expect(emit).not.toHaveBeenCalled();
          await svc.applyTerminal(seed.flowRunId, agentCtx(seed.orgId), { status: RunStatusENUM.SUCCEEDED, attempt: 2 });
          expect((await reload(seed)).status).toBe(RunStatusENUM.SUCCEEDED);
        } finally {
          await teardown(seed);
        }
      }
    });
  });

  // -------------------------------------------------------------------------
  // F4 — heartbeat writer CAS
  // -------------------------------------------------------------------------

  it('F4: heartbeat on a RUNNING run bumps heartbeatAt (writer CAS)', async () => {
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, workerId: WORKER_ID, heartbeatAt: null });
    try {
      const { svc } = makeSvc();

      await expect(svc.heartbeat(seed.flowRunId, agentCtx(seed.orgId))).resolves.toEqual({ cancelRequested: false });

      const row = await reload(seed);
      expect(row.heartbeatAt).toBeInstanceOf(Date);
    } finally {
      await teardown(seed);
    }
  });

  it('F4: replica lag cannot 410 a live run — heartbeat succeeds via the writer CAS even when the (stale) replica would read terminal', async () => {
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, workerId: WORKER_ID, heartbeatAt: null });
    try {
      // A stale replica read would say SUCCEEDED. The NEW heartbeat never
      // consults the replica for the gate, so the live RUNNING row is bumped.
      const staleSucceeded = { ...(await reload(seed)), status: RunStatusENUM.SUCCEEDED } as FlowRun;
      const { svc } = makeSvc(() => Promise.resolve(staleSucceeded));

      await expect(svc.heartbeat(seed.flowRunId, agentCtx(seed.orgId))).resolves.toEqual({ cancelRequested: false });

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.RUNNING);
      expect(row.heartbeatAt).toBeInstanceOf(Date);
    } finally {
      await teardown(seed);
    }
  });

  it('F4: heartbeat on a run terminal-on-primary is a no-op (affected 0) → 410, heartbeatAt NOT bumped', async () => {
    const seed = await seedRun({ status: RunStatusENUM.SUCCEEDED, workerId: WORKER_ID, heartbeatAt: null });
    try {
      const { svc } = makeSvc();

      await expect(svc.heartbeat(seed.flowRunId, agentCtx(seed.orgId))).rejects.toBeInstanceOf(GoneException);

      const row = await reload(seed);
      expect(row.heartbeatAt).toBeNull(); // CAS on status=RUNNING matched nothing
    } finally {
      await teardown(seed);
    }
  });

  it('F4: heartbeat 404s when the run is not this agent (tenancy scope preserved in the CAS)', async () => {
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, workerId: 'agent:someone-else', executionTargetAgentId: randomUUID(), heartbeatAt: null });
    try {
      const { svc } = makeSvc();

      await expect(svc.heartbeat(seed.flowRunId, agentCtx(seed.orgId))).rejects.toBeInstanceOf(NotFoundException);

      const row = await reload(seed);
      expect(row.heartbeatAt).toBeNull();
    } finally {
      await teardown(seed);
    }
  });
});
