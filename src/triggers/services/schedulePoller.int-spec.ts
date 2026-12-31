/**
 * SchedulePollerService — real-PG integration tests (Task C7).
 *
 * Exercises the exactly-once core: per-trigger atomic claim (FOR UPDATE SKIP
 * LOCKED + re-check), nextFireAt advance + FlowRun insert in one transaction,
 * BullMQ enqueue post-commit, overlapPolicy=SKIP, publish gate, and missed-tick
 * no-backfill semantics.
 *
 * Boots a LEAN TestingModule (NOT the full AppModule, NOT ScheduleModule.forRoot
 * — so the real @Cron never auto-fires; we call runOnce() manually). Wires the
 * real RunsEnqueueService + its lightweight collaborators against the configured
 * kineticflux_svc_test Postgres + the dev Redis. The test flow is cost-free (a
 * single no-op component node, no costContract) so the budget gate never runs.
 *
 * Run via: npm run test:int  (sets NODE_ENV=test + the *_test DB).
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { EventEmitterModule } from '@nestjs/event-emitter';
import { SchedulerRegistry } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, FlowVersion, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, Trigger, TriggerKindENUM, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { SchedulePollerService } from './schedulePoller.service.js';

// The two gates part company here (flow-compute billing, ruling #3).
//
// The CENTS gate must still never be consulted: the test flow has no
// cost-incurring component, so graphHasCostIncurringComponent() is false and
// assertCanProceed() is never reached. Throw loudly if it ever is.
//
// The CREDITS gate now IS consulted, on this flow and every other, because a
// scheduled run of a pure-integration flow still consumes billable compute
// time. It resolves here so the poller fires; the credit-exhausted path is
// covered as a unit test in runsEnqueue.credit.spec.ts.
const budgetGateStub = {
  assertCanProceed: jest.fn(() => {
    throw new Error('BudgetGate.assertCanProceed should not be called for a cost-free flow');
  }),
  assertCreditsAvailable: jest.fn().mockResolvedValue(undefined),
};

// A cost-free single-node graph (no manifest -> no costContract).
const COST_FREE_GRAPH = {
  nodes: [{ id: 'sched-trigger', type: 'trigger', position: { x: 0, y: 0 }, data: {} }],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

const dbCfg = {
  type: 'postgres' as const,
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME ?? 'kineticflux',
  entities: ENTITIES,
  synchronize: false,
  logging: false,
};

describe('SchedulePollerService — exactly-once integration', () => {
  let moduleRef: TestingModule;
  let poller: SchedulePollerService;
  let orgRepo: Repository<Organization>;
  let userRepo: Repository<User>;
  let flowRepo: Repository<Flow>;
  let versionRepo: Repository<FlowVersion>;
  let triggerRepo: Repository<Trigger>;
  let runRepo: Repository<FlowRun>;

  // Per-test bookkeeping for cleanup.
  let orgId: string;
  let userId: string;
  let flowId: string;
  let triggerId: string;

  beforeAll(async () => {
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot(dbCfg),
        TypeOrmModule.forRoot({ ...dbCfg, name: 'read' }),
        TypeOrmModule.forFeature(ENTITIES),
        TypeOrmModule.forFeature(ENTITIES, 'read'),
        EventEmitterModule.forRoot(),
        BullModule.forRootAsync({
          useFactory: () => ({
            connection: { url: process.env.REDIS_URL ?? 'redis://localhost:6379', maxRetriesPerRequest: null },
          }),
        }),
      ],
      providers: [
        KFEventEmitterV2,
        ArtifactValidationService,
        PayloadOffloadService,
        { provide: BudgetGate, useValue: budgetGateStub },
        RunsEnqueueService,
        { provide: SHARED_REDIS_CLIENT, useValue: { publish: () => Promise.resolve(0) } },
        // Constructor index [3] — the poller's onModuleInit registers its setInterval
        // handle here. This lean TestingModule doesn't import ScheduleModule.forRoot,
        // so it needs its own stub (mirrors schedulePoller.service.spec.ts).
        { provide: SchedulerRegistry, useValue: { addInterval: jest.fn(), deleteInterval: jest.fn() } },
        SchedulePollerService,
      ],
    }).compile();

    poller = moduleRef.get(SchedulePollerService);
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    userRepo = moduleRef.get(getRepositoryToken(User));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    versionRepo = moduleRef.get(getRepositoryToken(FlowVersion));
    triggerRepo = moduleRef.get(getRepositoryToken(Trigger));
    runRepo = moduleRef.get(getRepositoryToken(FlowRun));

    // Install the dev-only org-filter guard on BOTH DataSources — exactly what
    // app boot does in dev/CI/staging. The poller's candidate read runs on the
    // 'read' connection; its claim/fire transaction runs on the default one. With
    // the guard active, the test would have CAUGHT the missing @cross-org marker:
    // a green here proves (a) the marker correctly exempts pickDueScheduleTriggers
    // and (b) hasActiveRun's org-scoped FlowRun query is clean.
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken('read')));
  }, 60000);

  afterAll(async () => {
    await moduleRef?.close();
  });

  afterEach(async () => {
    // Tear down in FK order: runs -> trigger -> version -> flow -> user -> org.
    // Tenant-scoped tables (flows, flow_runs) are deleted WITH organizationId so
    // these teardown queries pass the org-filter guard too — only the poller's
    // intentional cross-org scan relies on the @cross-org marker.
    if (flowId && orgId) await runRepo.delete({ flowId, organizationId: orgId });
    if (triggerId) await triggerRepo.delete({ triggerId });
    if (flowId && orgId) {
      // Detach version pointers before deleting versions (FK from flow -> version is SET via column).
      await flowRepo.update({ flowId, organizationId: orgId }, { publishedVersionId: null, draftVersionId: null });
      await versionRepo.delete({ flowId }); // flow_versions is NOT a tenant-scoped table
      await flowRepo.delete({ flowId, organizationId: orgId });
    }
    if (userId) await userRepo.delete({ userId });
    if (orgId) await orgRepo.delete({ organizationId: orgId });
    orgId = userId = flowId = triggerId = '';
  });

  /**
   * Stage an org + user + flow + published version + one SCHEDULE trigger.
   * `nextFireAt` and `published`/`overlapPolicy` are caller-controlled.
   */
  async function stage(opts: { nextFireAt: Date; published?: boolean; overlapPolicy?: 'SKIP' | 'ALLOW'; cron?: string }): Promise<void> {
    const published = opts.published ?? true;
    const overlapPolicy = opts.overlapPolicy ?? 'SKIP';
    const cron = opts.cron ?? '*/5 * * * *'; // every 5 minutes

    const org = await orgRepo.save(orgRepo.create({ name: 'sched-org', slug: `sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    orgId = org.organizationId;

    const user = await userRepo.save(
      userRepo.create({
        // verificationCode is @Generated('uuid') — let the DB fill it.
        emailOrUserName: `sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`,
        name: 'Sched Tester',
        userVerified: true,
      }),
    );
    userId = user.userId;

    const flow = await flowRepo.save(flowRepo.create({ organizationId: orgId, name: 'sched-flow', isActive: true }));
    flowId = flow.flowId;

    const version = await versionRepo.save(
      versionRepo.create({
        organizationId: orgId,
        flowId: flow.flowId,
        versionNumber: 1,
        data: COST_FREE_GRAPH,
        createdByUserId: userId,
        publishedAt: new Date(),
      }),
    );

    await flowRepo.update({ flowId: flow.flowId, organizationId: orgId }, { publishedVersionId: published ? version.flowVersionId : null, draftVersionId: version.flowVersionId });

    const trigger = await triggerRepo.save(
      triggerRepo.create({
        organizationId: orgId,
        flowId: flow.flowId,
        vertexId: 'sched-trigger',
        kind: TriggerKindENUM.SCHEDULE,
        enabled: true,
        config: { mode: 'cron', cron, timezone: 'UTC', overlapPolicy },
        nextFireAt: opts.nextFireAt,
      }),
    );
    triggerId = trigger.triggerId;
  }

  function countRuns(): Promise<number> {
    // org-scoped so the guard accepts this flow_runs SELECT.
    return runRepo.count({ where: { triggerId, organizationId: orgId } });
  }

  async function freshNextFireAt(): Promise<Date> {
    const t = await triggerRepo.findOneOrFail({ where: { triggerId } });
    return t.nextFireAt!;
  }

  it('case 1: a single due SCHEDULE trigger fires exactly one run + advances nextFireAt to the future', async () => {
    const now = new Date();
    const due = new Date(now.getTime() - 1000); // 1s ago -> due
    await stage({ nextFireAt: due });
    budgetGateStub.assertCreditsAvailable.mockClear();

    await poller.runOnce(now);

    // The gate split reached the scheduled path end-to-end: this cost-free flow
    // cleared the credits gate (and, per the stub, never touched the cents one).
    // SVC-SEC-054 ruling #18: the gate now takes a REQUIRED `onDegraded` posture.
    // The schedule poller is an ADMISSION caller — nothing has been minted yet, so
    // a token-svc outage must refuse rather than let the tick run unmetered. This
    // assertion pins that classification, not just that the gate was consulted.
    expect(budgetGateStub.assertCreditsAvailable).toHaveBeenCalledWith(orgId, 'deny');
    expect(await countRuns()).toBe(1);
    const run = await runRepo.findOneOrFail({ where: { triggerId, organizationId: orgId } });
    expect(run.triggeredBy).toBe(RunTriggerENUM.SCHEDULE);
    expect(run.status).toBe(RunStatusENUM.QUEUED);

    const advanced = await freshNextFireAt();
    expect(advanced.getTime()).toBeGreaterThan(now.getTime());
  });

  it('case 2: two concurrent runOnce() on the same due trigger create EXACTLY ONE run', async () => {
    const now = new Date();
    await stage({ nextFireAt: new Date(now.getTime() - 1000) });

    // A second pod: the in-flight guard would skip a second call on one instance.
    const otherPod = new SchedulePollerService(triggerRepo, moduleRef.get<DataSource>(getDataSourceToken()), moduleRef.get(RunsEnqueueService), moduleRef.get(SchedulerRegistry));
    await Promise.all([poller.runOnce(now), otherPod.runOnce(now)]);

    expect(await countRuns()).toBe(1);
    const advanced = await freshNextFireAt();
    expect(advanced.getTime()).toBeGreaterThan(now.getTime());
  });

  it('case 3: overlapPolicy=SKIP with an existing RUNNING run -> no new run, but nextFireAt STILL advances', async () => {
    const now = new Date();
    const due = new Date(now.getTime() - 1000);
    await stage({ nextFireAt: due, overlapPolicy: 'SKIP' });

    // Direct-INSERT an in-flight RUNNING run for this trigger (don't rely on the worker).
    await runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        triggerId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.SCHEDULE,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: COST_FREE_GRAPH,
      }),
    );

    await poller.runOnce(now);

    // Still exactly the one pre-existing RUNNING run — no new QUEUED run created.
    expect(await countRuns()).toBe(1);
    const onlyRun = await runRepo.findOneOrFail({ where: { triggerId, organizationId: orgId } });
    expect(onlyRun.status).toBe(RunStatusENUM.RUNNING);

    // nextFireAt advanced anyway (the lease commits; we don't re-fire next tick).
    const advanced = await freshNextFireAt();
    expect(advanced.getTime()).toBeGreaterThan(now.getTime());
  });

  it('leaves the schedule of a flow that is being saved for the next tick, and does not wait for it (svc-116-02)', async () => {
    const now = new Date();
    const due = new Date(now.getTime() - 1000);
    await stage({ nextFireAt: due });
    await moduleRef.get<DataSource>(getDataSourceToken()).transaction(async (em) => {
      await em.findOneOrFail(Flow, { where: { flowId, organizationId: orgId }, lock: { mode: 'pessimistic_write' } });
      await poller.runOnce(now);
    });
    expect(await countRuns()).toBe(0);
    expect(await freshNextFireAt()).toEqual(due);
    await poller.runOnce(now);
    expect(await countRuns()).toBe(1);
  });

  it('case 4: an unpublished flow (publishedVersionId null) is not fired', async () => {
    const now = new Date();
    await stage({ nextFireAt: new Date(now.getTime() - 1000), published: false });

    // Not a candidate (the pick query requires flow.publishedVersionId IS NOT NULL),
    // so runOnce() does nothing and nextFireAt is untouched.
    await poller.runOnce(now);

    expect(await countRuns()).toBe(0);
  });

  it('case 5: a missed tick (nextFireAt far in the past) fires ONCE and jumps to the next FUTURE cron instant (no backfill)', async () => {
    const now = new Date();
    const longAgo = new Date(now.getTime() - 6 * 60 * 60 * 1000); // 6h ago (~72 missed 5-min ticks)
    await stage({ nextFireAt: longAgo, cron: '*/5 * * * *' });

    await poller.runOnce(now);

    // Exactly one run — NOT one per missed tick.
    expect(await countRuns()).toBe(1);

    // nextFireAt jumped to the next future instant, within one cron interval of now
    // (not 6h of accumulated backfill).
    const advanced = await freshNextFireAt();
    expect(advanced.getTime()).toBeGreaterThan(now.getTime());
    expect(advanced.getTime()).toBeLessThanOrEqual(now.getTime() + 5 * 60 * 1000 + 1000);
  });

  // svc-115-03: a daily fire must survive a token-svc outage.
  it('case 6: no credit answer -> no run and nextFireAt untouched; the next tick fires it once', async () => {
    const now = new Date();
    const due = new Date(now.getTime() - 1000);
    await stage({ nextFireAt: due, cron: '0 0 * * *' });
    budgetGateStub.assertCreditsAvailable.mockRejectedValueOnce(new BudgetGateUnavailableException('credit_check'));

    await poller.runOnce(now);
    expect(await countRuns()).toBe(0);
    expect((await freshNextFireAt()).getTime()).toBe(due.getTime());

    await poller.runOnce(now);
    expect(await countRuns()).toBe(1);
    const run = await runRepo.findOneOrFail({ where: { triggerId, organizationId: orgId } });
    expect(run.inputs).toEqual({ 'sched-trigger': { scheduledFor: due.toISOString(), timezone: 'UTC' } });
    expect((await freshNextFireAt()).getTime()).toBeGreaterThan(now.getTime());
  });
});
