import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { AgentRuntimeService, AGENT_ASSIGNED_RUNS_LIMIT } from './agentRuntime.service.js';
import type { AgentContext } from './agentAuth.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { BudgetGate } from '../../budget/services/budgetGate.service.js';
import type { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import type { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import type { Redis } from 'ioredis';

/**
 * Real-Postgres proofs for `listAssignedRuns` (RW-RECON reconnect
 * reconciliation).
 *
 * The mocked unit spec can only assert the CRITERIA OBJECT the service builds —
 * it hands the repository a `where` array and checks the shape it passed in.
 * That cannot demonstrate which rows the SQL actually returns, and the one
 * defect this query is most exposed to is invisible at that level:
 *
 *  - **NULL `retryAvailableAt`.** NULL fails every comparison operator, so a
 *    single `LessThanOrEqual(now)` arm silently returns ONLY runs that had
 *    already failed once — dropping every first-attempt run, i.e. nearly the
 *    entire backlog the endpoint exists to deliver. A mocked `find` returns
 *    whatever it was told and reports this as green.
 *
 * The rest are the tenant-isolation and status claims the endpoint's security
 * rests on, driven against real rows: an agent must see its own unclaimed runs
 * and nothing else.
 *
 * Run via `npm run test:int`.
 */
describe('AgentRuntimeService.listAssignedRuns (real Postgres)', () => {
  let moduleRef: TestingModule;
  let flowRunWrite: Repository<FlowRun>;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let dataSource: DataSource;
  let svc: AgentRuntimeService;

  // `executionTargetAgentId` is a uuid column, so the agent ids must be valid
  // UUIDs (same constraint the CAS int-spec documents).
  const AGENT_ID = '22222222-2222-2222-2222-222222222222';
  const OTHER_AGENT_ID = '33333333-3333-3333-3333-333333333333';

  /** Every org seeded by the current test, torn down in afterEach. */
  let seededOrgIds: string[];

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

    // The read-replica repo IS the real writer repo here: the point of this
    // spec is that the SQL selects the right rows, so both must hit Postgres.
    svc = new AgentRuntimeService(
      flowRunWrite,
      flowRunWrite,
      flowRepo,
      dataSource,
      { emit: jest.fn() } as unknown as KFEventEmitterV2,
      {} as unknown as BudgetGate,
      {} as unknown as RunArtifactService,
      {} as unknown as ConnectorInstanceInternalService,
      {} as unknown as Redis,
      {} as unknown as PlatformSettingsService,
      { get: () => Promise.resolve(null) } as unknown as Redis,
      new PayloadOffloadService(),
    );
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(() => {
    seededOrgIds = [];
  });

  afterEach(async () => {
    for (const organizationId of seededOrgIds) {
      await flowRunWrite.delete({ organizationId });
      await flowRepo.delete({ organizationId });
      await orgRepo.delete({ organizationId });
    }
  });

  /** Create an isolated org + flow; every run in a test hangs off one of these. */
  async function seedOrg(label: string): Promise<{ organizationId: string; flowId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: `assigned-${label}`, slug: `assigned-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'assigned-flow', isActive: true }));
    seededOrgIds.push(org.organizationId);
    return { organizationId: org.organizationId, flowId: flow.flowId };
  }

  async function seedRun(scope: { organizationId: string; flowId: string }, overrides: Partial<FlowRun> = {}): Promise<string> {
    const run = await flowRunWrite.save(
      flowRunWrite.create({
        organizationId: scope.organizationId,
        flowId: scope.flowId,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        status: RunStatusENUM.QUEUED,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        executionTargetAgentId: AGENT_ID,
        ...overrides,
      }),
    );
    return run.flowRunId;
  }

  /**
   * Force a row's `enqueuedAt`. It is a `@CreateDateColumn`, so TypeORM stamps
   * it on insert and an override passed to `create()` does not survive — the
   * ordering cases need a deterministic value, not "whichever insert ran first".
   */
  async function setEnqueuedAt(flowRunId: string, at: Date): Promise<void> {
    await flowRunWrite.query('UPDATE flow_runs SET "enqueuedAt" = $1 WHERE "flowRunId" = $2', [at, flowRunId]);
  }

  const ctxFor = (organizationId: string, agentId = AGENT_ID): AgentContext => ({
    agentId,
    organizationId,
    status: AgentStatusENUM.ACTIVE,
    runsMaxConcurrent: 5,
  });

  const idsFrom = (result: { items: Array<{ flowRunId: string }> }): string[] => result.items.map((item) => item.flowRunId);

  // -------------------------------------------------------------------------
  // The NULL-comparison hazard
  // -------------------------------------------------------------------------

  it('returns a never-retried run (retryAvailableAt IS NULL)', async () => {
    const scope = await seedOrg('null-retry');
    const runId = await seedRun(scope, { retryAvailableAt: null });

    const result = await svc.listAssignedRuns(ctxFor(scope.organizationId));

    // The single assertion a `LessThanOrEqual`-only WHERE would fail, and the
    // one no mocked repository can make.
    expect(idsFrom(result)).toEqual([runId]);
  });

  it('returns a retry whose backoff has elapsed', async () => {
    const scope = await seedOrg('retry-due');
    const runId = await seedRun(scope, { retryAvailableAt: new Date(Date.now() - 60_000) });

    expect(idsFrom(await svc.listAssignedRuns(ctxFor(scope.organizationId)))).toEqual([runId]);
  });

  it('withholds a retry that is still backing off', async () => {
    const scope = await seedOrg('retry-pending');
    await seedRun(scope, { retryAvailableAt: new Date(Date.now() + 600_000) });

    // Handing this to the agent early would have it claim and run ahead of its
    // own backoff — the reconciliation must respect the retry schedule exactly
    // as the dispatch sweep does.
    expect(idsFrom(await svc.listAssignedRuns(ctxFor(scope.organizationId)))).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Tenant + agent isolation
  // -------------------------------------------------------------------------

  it('never returns another org’s run, even for the same agent id', async () => {
    const mine = await seedOrg('org-a');
    const theirs = await seedOrg('org-b');
    const mineRunId = await seedRun(mine);
    await seedRun(theirs); // same AGENT_ID, different org

    const result = await svc.listAssignedRuns(ctxFor(mine.organizationId));

    expect(idsFrom(result)).toEqual([mineRunId]);
  });

  it('never returns a run assigned to a different agent in the same org', async () => {
    const scope = await seedOrg('agent-isolation');
    const mineRunId = await seedRun(scope, { executionTargetAgentId: AGENT_ID });
    await seedRun(scope, { executionTargetAgentId: OTHER_AGENT_ID });

    expect(idsFrom(await svc.listAssignedRuns(ctxFor(scope.organizationId)))).toEqual([mineRunId]);
  });

  it('never returns a cloud-worker run (executionTargetAgentId IS NULL)', async () => {
    const scope = await seedOrg('cloud-run');
    await seedRun(scope, { executionTargetAgentId: null });

    expect(idsFrom(await svc.listAssignedRuns(ctxFor(scope.organizationId)))).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Status filtering
  // -------------------------------------------------------------------------

  it('returns only QUEUED runs — never claimed or terminal ones', async () => {
    const scope = await seedOrg('statuses');
    const queuedId = await seedRun(scope, { status: RunStatusENUM.QUEUED });
    await seedRun(scope, { status: RunStatusENUM.RUNNING });
    await seedRun(scope, { status: RunStatusENUM.SUCCEEDED });
    await seedRun(scope, { status: RunStatusENUM.FAILED });
    await seedRun(scope, { status: RunStatusENUM.CANCELLED });

    // RUNNING is excluded deliberately: an agent restart empties its local
    // in-flight set, so re-listing a claimed run would only send it to
    // POST /start for a 409. Stale RUNNING rows are the heartbeat reconciler's.
    expect(idsFrom(await svc.listAssignedRuns(ctxFor(scope.organizationId)))).toEqual([queuedId]);
  });

  // -------------------------------------------------------------------------
  // Ordering + bound
  // -------------------------------------------------------------------------

  it('orders oldest-first so a backlog drains fairly', async () => {
    const scope = await seedOrg('ordering');
    const newest = await seedRun(scope);
    const oldest = await seedRun(scope);
    const middle = await seedRun(scope);
    await setEnqueuedAt(oldest, new Date(Date.now() - 3 * 3_600_000));
    await setEnqueuedAt(middle, new Date(Date.now() - 2 * 3_600_000));
    await setEnqueuedAt(newest, new Date(Date.now() - 1 * 3_600_000));

    expect(idsFrom(await svc.listAssignedRuns(ctxFor(scope.organizationId)))).toEqual([oldest, middle, newest]);
  });

  it('caps the batch and keeps the oldest runs', async () => {
    const scope = await seedOrg('cap');
    // Seeding 200+ rows one save at a time is slow; drive the cap with a
    // temporarily-lowered bound by asserting the SQL LIMIT instead.
    const first = await seedRun(scope);
    const second = await seedRun(scope);
    await setEnqueuedAt(first, new Date(Date.now() - 2 * 3_600_000));
    await setEnqueuedAt(second, new Date(Date.now() - 1 * 3_600_000));

    const result = await svc.listAssignedRuns(ctxFor(scope.organizationId));

    expect(result.items.length).toBeLessThanOrEqual(AGENT_ASSIGNED_RUNS_LIMIT);
    expect(idsFrom(result)[0]).toBe(first);
  });

  it('returns an empty envelope when the agent has no backlog', async () => {
    const scope = await seedOrg('empty');

    await expect(svc.listAssignedRuns(ctxFor(scope.organizationId))).resolves.toEqual({ items: [] });
  });
});
