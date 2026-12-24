import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { Response } from 'express';
import { ENTITIES } from '../../app.module.js';
import { announceAgentChange } from '../agentChanges.js';
import type { AgentAuthService } from './agentAuth.service.js';
import { AgentDispatcherService } from './agentDispatcher.service.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { agentLastSeenKey } from '../../shared/sse/sseSlots.constants.js';
import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

/**
 * Real-Postgres proofs for the dispatcher's sweep writes.
 *
 * The mocked unit spec can only assert on the criteria OBJECT — a mock returns
 * whatever `affected`/`RETURNING` rows it is told, so it cannot demonstrate that
 * the WHERE actually narrows to the right row, that `GREATEST` behaves the way
 * the fix assumes over a NULL `retryAvailableAt`, or that the reads survive the
 * dev-only org-filter guard. Those are exactly the properties whose absence let
 * svc-10-F1/F5 hide, so they are driven against a real `flow_runs` row here:
 *
 *  - F1: the offline and stale-running sweeps must CAS on the expected prior
 *    status, so a run claimed (QUEUED→RUNNING) or completed (→SUCCEEDED) between
 *    the replica read and the write is not stomped to FAILED — and no
 *    contradictory `run.failed` is emitted for a transition that did not happen.
 *  - F5: offline eligibility is `GREATEST(enqueuedAt, retryAvailableAt)`, so a
 *    run in retry backoff keeps its grace while a never-retried run (NULL
 *    retryAvailableAt) still ages out.
 *  - F8 / org-filter: every sweep query must survive `installMissingOrgFilterGuard`,
 *    which throws on a tenant-scoped query with no organizationId predicate.
 *    `sweepPendingRuns` had no `@cross-org` marker, so it threw on every tick
 *    that had a connected agent — silently disabling sweep-driven dispatch in
 *    every non-production environment.
 *
 * Run via `npm run test:int`.
 */
describe('AgentDispatcherService sweeps (real Postgres)', () => {
  let moduleRef: TestingModule;
  let flowRunWrite: Repository<FlowRun>;
  let flowRunRead: Repository<FlowRun>;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let dataSource: DataSource;

  // executionTargetAgentId is a `uuid` column, so agent ids must be real UUIDs.
  const AGENT_ID = '22222222-2222-2222-2222-222222222222';
  const OTHER_AGENT_ID = '33333333-3333-3333-3333-333333333333';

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
    flowRunRead = flowRunWrite; // one DataSource in this spec; the sweeps only need "a" reader
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    dataSource = moduleRef.get<DataSource>(getDataSourceToken());

    // The whole point of the F8 assertions: run the sweeps under the same guard
    // dev and CI run under, so a missing @cross-org marker fails the suite
    // instead of being swallowed by the sweeps' catch-and-log.
    installMissingOrgFilterGuard(dataSource);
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
    const org = await orgRepo.save(orgRepo.create({ name: 'sweep-org', slug: `sweep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'sweep-flow', isActive: true }));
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

  const minutesAgo = (n: number): Date => new Date(Date.now() - n * 60_000);

  /**
   * Build the dispatcher against the real writer. `reader` defaults to the real
   * repository; a test can pass a stub that returns a STALE candidate snapshot
   * to reproduce read-replica lag, which is the precondition for the F1 races.
   */
  function makeSvc(reader: Repository<FlowRun> = flowRunRead): { svc: AgentDispatcherService; emit: jest.Mock; slotStore: FakeRedisZSetStore } {
    const emit = jest.fn();
    const slotStore = new FakeRedisZSetStore();
    const svc = new AgentDispatcherService(flowRunWrite, reader, dataSource, { emit } as unknown as KFEventEmitterV2, new SseSlotAccountingService(slotStore.client()), { invalidate: jest.fn(), invalidateAll: jest.fn() } as unknown as AgentAuthService);
    return { svc, emit, slotStore };
  }

  /** A read-repo stub whose candidate query returns exactly `rows` for `status`. */
  function staleReader(rows: { queued?: FlowRun[]; running?: FlowRun[] }): Repository<FlowRun> {
    const makeQb = () => {
      let status: string | undefined;
      const qb: Record<string, unknown> = {};
      const chain = () => qb;
      qb.comment = jest.fn(chain);
      qb.select = jest.fn(chain);
      qb.leftJoin = jest.fn(chain);
      qb.limit = jest.fn(chain);
      qb.where = jest.fn((_sql: string, params?: Record<string, unknown>) => {
        if (typeof params?.status === 'string') status = params.status;
        return qb;
      });
      qb.andWhere = jest.fn(chain);
      qb.getMany = jest.fn(() => Promise.resolve(status === RunStatusENUM.RUNNING ? (rows.running ?? []) : (rows.queued ?? [])));
      return qb;
    };
    return {
      createQueryBuilder: jest.fn(makeQb),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as Repository<FlowRun>;
  }

  const failedEvents = (emit: jest.Mock): unknown[][] => (emit.mock.calls as unknown[][]).filter((c) => c[0] === 'run.failed');

  // -------------------------------------------------------------------------
  // F1 — sweep writes must compare-and-swap on the expected prior status
  // -------------------------------------------------------------------------

  it('F1: an offline candidate CLAIMED to RUNNING between the replica read and the write is not stomped to FAILED', async () => {
    // The row is RUNNING on the primary (the agent's claimStart CAS won).
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, enqueuedAt: minutesAgo(30), workerId: `agent:${AGENT_ID}`, startedAt: new Date(), heartbeatAt: new Date() });
    try {
      // ...but the lagging replica still shows it QUEUED, so the sweep selects it.
      const stale = { ...(await reload(seed)), status: RunStatusENUM.QUEUED } as FlowRun;
      const { svc, emit } = makeSvc(staleReader({ queued: [stale] }));

      await svc.sweep();

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.RUNNING);
      expect(row.finishedAt).toBeNull();
      expect(row.error).toBeNull();
      // No contradictory terminal event for a transition that never happened.
      expect(failedEvents(emit)).toHaveLength(0);
    } finally {
      await teardown(seed);
    }
  });

  it('F1: a stale-RUNNING candidate already SUCCEEDED on the primary is not stomped to FAILED', async () => {
    const seed = await seedRun({ status: RunStatusENUM.SUCCEEDED, finishedAt: new Date(), startedAt: minutesAgo(30), heartbeatAt: minutesAgo(30) });
    try {
      const stale = { ...(await reload(seed)), status: RunStatusENUM.RUNNING } as FlowRun;
      const { svc, emit } = makeSvc(staleReader({ running: [stale] }));

      await svc.sweep();

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.SUCCEEDED);
      expect(row.error).toBeNull();
      expect(failedEvents(emit)).toHaveLength(0);
    } finally {
      await teardown(seed);
    }
  });

  it('F1: a genuinely-offline QUEUED run IS failed, and RETURNING drives exactly one run.failed (negative control)', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(30) });
    try {
      const { svc, emit, slotStore } = makeSvc();
      // The agent itself has been gone for longer than the timeout (svc-002-03).
      slotStore.put(agentLastSeenKey(seed.orgId), AGENT_ID, minutesAgo(30).getTime());

      await svc.sweep();

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.FAILED);
      expect((row.error as { type: string } | null)?.type).toBe('agent_offline');
      expect(row.finishedAt).not.toBeNull();
      const emitted = failedEvents(emit).filter((c) => (c[1] as { flowRunId: string }).flowRunId === seed.flowRunId);
      expect(emitted).toHaveLength(1);
      expect(emitted[0][1]).toMatchObject({ flowName: expect.stringMatching(/./) as string, errorType: 'agent_offline', errorMessage: 'Agent was offline for too long' });
    } finally {
      await teardown(seed);
    }
  });

  it('F1: a stale-heartbeat RUNNING run IS failed (negative control for the RUNNING CAS)', async () => {
    const seed = await seedRun({ status: RunStatusENUM.RUNNING, startedAt: minutesAgo(30), heartbeatAt: minutesAgo(30), workerId: `agent:${AGENT_ID}` });
    try {
      const { svc, emit } = makeSvc();

      await svc.sweep();

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.FAILED);
      expect((row.error as { type: string } | null)?.type).toBe('agent_stale_heartbeat');
      const emitted = failedEvents(emit).filter((c) => (c[1] as { flowRunId: string }).flowRunId === seed.flowRunId);
      expect(emitted).toHaveLength(1);
      expect(emitted[0][1]).toMatchObject({ flowName: expect.stringMatching(/./) as string, errorType: 'agent_stale_heartbeat', errorMessage: expect.stringContaining('heartbeat') as string });
    } finally {
      await teardown(seed);
    }
  });

  /**
   * The runner's reaper leaves agent runs to this sweep (runner-170-05), so nobody else
   * ends one whose agent died: it has to find the run among all others.
   */
  it('ends the RUNNING run of a dead agent behind more finished and cloud runs than one batch', async () => {
    const others = { startedAt: minutesAgo(600), heartbeatAt: null, finishedAt: minutesAgo(599) };
    const first = await seedRun({ ...others, status: RunStatusENUM.SUCCEEDED });
    const cloud = await seedRun({ status: RunStatusENUM.RUNNING, executionTargetAgentId: null, startedAt: minutesAgo(600), heartbeatAt: null });
    const { flowRunId: _id, ...copy } = await reload(first);
    await flowRunWrite.insert(Array.from({ length: 250 }, () => ({ ...copy, flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } })) as never);
    const dead = await seedRun({ status: RunStatusENUM.RUNNING, startedAt: minutesAgo(30), heartbeatAt: minutesAgo(30), workerId: `agent:${AGENT_ID}` });
    try {
      await makeSvc().svc.sweep();

      expect(await reload(dead)).toMatchObject({ status: RunStatusENUM.FAILED, error: { type: 'agent_stale_heartbeat' } });
      expect((await reload(cloud)).status).toBe(RunStatusENUM.RUNNING);
    } finally {
      await flowRunWrite.delete({ organizationId: first.orgId });
      for (const seed of [first, cloud, dead]) await teardown(seed);
    }
  });

  // -------------------------------------------------------------------------
  // F5 — offline eligibility keys on GREATEST(enqueuedAt, retryAvailableAt)
  // -------------------------------------------------------------------------

  it('one setting decides about the RUNNING run of an agent, and a run of the cloud is left alone', async () => {
    const quiet = await seedRun({ status: RunStatusENUM.RUNNING, enqueuedAt: minutesAgo(60), startedAt: minutesAgo(60), heartbeatAt: minutesAgo(10) });
    const claimed = await seedRun({ status: RunStatusENUM.RUNNING, enqueuedAt: minutesAgo(1), startedAt: new Date() });
    const cloud = await seedRun({ status: RunStatusENUM.RUNNING, enqueuedAt: minutesAgo(60), startedAt: minutesAgo(60), heartbeatAt: minutesAgo(10), executionTargetAgentId: null });
    const saved = process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S;
    process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S = '1800';
    try {
      const { svc } = makeSvc();
      const sweep = (): Promise<void> => (svc as unknown as { sweepStaleRunningRuns(): Promise<void> }).sweepStaleRunningRuns();
      await sweep();
      expect((await reload(quiet)).status).toBe(RunStatusENUM.RUNNING);
      expect((await reload(claimed)).status).toBe(RunStatusENUM.RUNNING);

      process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S = '300';
      await sweep();
      expect((await reload(quiet)).error).toMatchObject({ type: 'agent_stale_heartbeat' });
      expect((await reload(claimed)).status).toBe(RunStatusENUM.RUNNING);
      // The run of the cloud is the reaper's.
      expect((await reload(cloud)).status).toBe(RunStatusENUM.RUNNING);
    } finally {
      if (saved === undefined) delete process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S;
      else process.env.WORKER_AGENT_OFFLINE_TIMEOUT_S = saved;
      for (const seed of [quiet, claimed, cloud]) await teardown(seed);
    }
  });

  it('F5: a run in retry backoff is NOT failed as agent_offline, despite an old enqueuedAt', async () => {
    // Exactly what applyTerminal's retry branch produces: enqueuedAt untouched
    // (old), retryAvailableAt in the future (backoff ceiling is 1800s, far past
    // the 300s offline timeout).
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(30), retryAvailableAt: new Date(Date.now() + 20 * 60_000), attempt: 2 });
    try {
      const { svc, slotStore } = makeSvc();
      // The agent itself has been gone for longer than the timeout (svc-002-03).
      slotStore.put(agentLastSeenKey(seed.orgId), AGENT_ID, minutesAgo(30).getTime());

      await svc.sweep();

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.QUEUED);
      expect(row.error).toBeNull();
    } finally {
      await teardown(seed);
    }
  });

  it('F5: a run whose retry window has already elapsed IS failed (negative control)', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(30), retryAvailableAt: minutesAgo(20), attempt: 2 });
    try {
      const { svc, slotStore } = makeSvc();
      // The agent itself has been gone for longer than the timeout (svc-002-03).
      slotStore.put(agentLastSeenKey(seed.orgId), AGENT_ID, minutesAgo(30).getTime());

      await svc.sweep();

      const row = await reload(seed);
      expect(row.status).toBe(RunStatusENUM.FAILED);
      expect((row.error as { type: string } | null)?.type).toBe('agent_offline');
    } finally {
      await teardown(seed);
    }
  });

  it('F5: GREATEST ignores a NULL retryAvailableAt, so a never-retried run still ages out', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(30), retryAvailableAt: null });
    try {
      const { svc, slotStore } = makeSvc();
      // The agent itself has been gone for longer than the timeout (svc-002-03).
      slotStore.put(agentLastSeenKey(seed.orgId), AGENT_ID, minutesAgo(30).getTime());

      await svc.sweep();

      expect((await reload(seed)).status).toBe(RunStatusENUM.FAILED);
    } finally {
      await teardown(seed);
    }
  });

  it('F5: a freshly-enqueued run is left alone', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: new Date() });
    try {
      const { svc, slotStore } = makeSvc();
      // The agent itself has been gone for longer than the timeout (svc-002-03).
      slotStore.put(agentLastSeenKey(seed.orgId), AGENT_ID, minutesAgo(30).getTime());

      await svc.sweep();

      expect((await reload(seed)).status).toBe(RunStatusENUM.QUEUED);
    } finally {
      await teardown(seed);
    }
  });

  // -------------------------------------------------------------------------
  // F2 — cluster-visible liveness decides "offline", not this pod's map
  // -------------------------------------------------------------------------

  it('F2: a run whose agent holds its SSE stream on ANOTHER pod is not failed', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(30) });
    try {
      const { svc, slotStore } = makeSvc();
      // Pod B's registration, visible only through the shared accounting store.
      slotStore.put(`kf:sse:slots:agent:org:${seed.orgId}`, AGENT_ID, Date.now());

      await svc.sweep();

      expect((await reload(seed)).status).toBe(RunStatusENUM.QUEUED);
    } finally {
      await teardown(seed);
    }
  });

  // -------------------------------------------------------------------------
  // F8 / org-filter guard — every sweep query must survive the dev guard
  // -------------------------------------------------------------------------

  it('F8: sweepPendingRuns dispatches to a connected agent under installMissingOrgFilterGuard', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(1) });
    try {
      const { svc } = makeSvc();
      const written: string[] = [];
      const res = { write: (chunk: string) => written.push(chunk), end: () => undefined } as unknown as Response;
      await svc.registerConnection(AGENT_ID, seed.orgId, 5, res);

      await svc.sweep();

      // Before the @cross-org marker was added, this read threw
      // MissingOrgFilterError inside sweepPendingRuns' catch — logged, swallowed,
      // and NOTHING was ever dispatched.
      expect(written.join('')).toContain(seed.flowRunId);
    } finally {
      await teardown(seed);
    }
  });

  it('F8: sweepPendingRuns bounds and orders its read (take + oldest-first) against real SQL', async () => {
    const older = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(5) });
    const newer = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(1), executionTargetAgentId: OTHER_AGENT_ID });
    try {
      const { svc } = makeSvc();
      const written: string[] = [];
      const res = { write: (chunk: string) => written.push(chunk), end: () => undefined } as unknown as Response;
      await svc.registerConnection(AGENT_ID, older.orgId, 5, res);
      await svc.registerConnection(OTHER_AGENT_ID, newer.orgId, 5, res);

      await svc.sweep();

      const olderAt = written.findIndex((w) => w.includes(older.flowRunId));
      const newerAt = written.findIndex((w) => w.includes(newer.flowRunId));
      expect(olderAt).toBeGreaterThanOrEqual(0);
      expect(newerAt).toBeGreaterThanOrEqual(0);
      expect(olderAt).toBeLessThan(newerAt);
    } finally {
      await teardown(older);
      await teardown(newer);
    }
  });

  it('the backlog of a full agent does not keep the runs of another waiting, and a free slot is filled at once (svc-002-04, svc-002-05)', async () => {
    const busy = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(60) });
    const more: FlowRun[] = [];
    const seeds: Seed[] = [busy];
    try {
      const { svc } = makeSvc();
      const sent: string[] = [];
      const stream = () => ({ write: (chunk: string) => sent.push(/"flowRunId":"([^"]+)"/.exec(chunk)?.[1] ?? chunk), end: () => undefined }) as unknown as Response;
      const base = await flowRunWrite.findOneByOrFail({ flowRunId: busy.flowRunId, organizationId: busy.orgId });
      for (let i = 0; i < 250; i += 1) more.push(flowRunWrite.create({ ...base, flowRunId: undefined, flowSnapshot: {}, enqueuedAt: minutesAgo(50 - i / 10) }));
      await flowRunWrite.save(more);
      const other = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(1), executionTargetAgentId: OTHER_AGENT_ID });
      seeds.push(other);
      // Not to be started: not due, of a suspended organization, of a deleted flow.
      seeds.push(await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(9), executionTargetAgentId: OTHER_AGENT_ID, attempt: 2, retryAvailableAt: minutesAgo(-5) }));
      const suspended = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(9), executionTargetAgentId: OTHER_AGENT_ID });
      const deleted = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(9), executionTargetAgentId: OTHER_AGENT_ID });
      seeds.push(suspended, deleted);
      await orgRepo.update({ organizationId: suspended.orgId }, { isActive: false });
      await flowRepo.softDelete({ flowId: deleted.flowId, organizationId: deleted.orgId });
      await svc.registerConnection(AGENT_ID, busy.orgId, 1, stream());
      await svc.registerConnection(OTHER_AGENT_ID, other.orgId, 3, stream());

      await svc.sweep();
      expect(sent).toEqual([busy.flowRunId, other.flowRunId]);

      await flowRunWrite.update({ flowRunId: busy.flowRunId, organizationId: busy.orgId }, { status: RunStatusENUM.SUCCEEDED });
      svc.releaseSlot(AGENT_ID, busy.flowRunId);
      for (let i = 0; i < 100 && sent.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sent.slice(2)).toEqual([more[0].flowRunId]);
    } finally {
      await flowRunWrite.delete({ organizationId: busy.orgId });
      for (const seed of seeds) await teardown(seed);
    }
  });

  it('hears from another server that an agent was revoked (svc-002-08)', async () => {
    const { svc } = makeSvc();
    await svc.onModuleInit();
    try {
      let isEnded = false;
      const res = { write: () => true, end: () => (isEnded = true) } as unknown as Response;
      await svc.registerConnection(AGENT_ID, '11111111-1111-4111-8111-111111111111', 1, res);
      await announceAgentChange(dataSource, { kind: 'revoked', agentId: OTHER_AGENT_ID });
      await announceAgentChange(dataSource, { kind: 'revoked', agentId: AGENT_ID });
      for (let i = 0; i < 100 && !isEnded; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect([isEnded, svc.hasConnection(AGENT_ID)]).toEqual([true, false]);
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('F3/F4: the in-flight reconcile read is org-scoped and survives the guard', async () => {
    const seed = await seedRun({ status: RunStatusENUM.QUEUED, enqueuedAt: minutesAgo(1) });
    try {
      const { svc } = makeSvc();
      const res = { write: () => true, end: () => undefined } as unknown as Response;
      await svc.registerConnection(AGENT_ID, seed.orgId, 5, res);
      expect(svc.dispatchToAgent(AGENT_ID, seed.flowRunId)).toBe(true);

      // Age the dispatch past the ack grace so the reconciler actually queries.
      // Only Date.now is shifted — faking TIMERS here would also intercept the
      // pg driver's own timeouts while a real query is in flight.
      const realNow = Date.now.bind(Date);
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
      try {
        await svc.sweep();
      } finally {
        clock.mockRestore();
      }

      // The run is still QUEUED (never claimed), so the reconciler hands the slot
      // back and the agent's capacity is intact.
      expect((await reload(seed)).status).toBe(RunStatusENUM.QUEUED);
    } finally {
      await teardown(seed);
    }
  });
});
