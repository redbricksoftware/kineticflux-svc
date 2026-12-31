/**
 * Queue-trigger delivery against real Postgres and Redis (runner-128-02,
 * runner-110-01, runner-155-01): every message gets exactly one run, and it
 * leaves its queue only after that run is committed.
 *
 * The queue is a stand-in that follows the poll contract: it drops a message when
 * `onMessage` resolved for it, and delivers the rest again on the next poll.
 *
 * Lean TestingModule, like schedulePoller.int-spec.ts. Run via `npm run test:int`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { DataSource, Repository } from 'typeorm';
import { Alert, Flow, FlowRun, FlowVersion, Organization, Trigger, RunPriorityTierENUM, RunTriggerENUM, TriggerKindENUM, User, uuidv7 } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { AlertService } from '../../alerts/services/alerts.service.js';
import { RunStatusAlertConsumer } from '../../alerts/eventControllers/runStatus.consumer.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { RunsEnqueueService, type KickoffTransactionInput } from '../../runs/services/runsEnqueue.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { POLL_DEDUP_KEY_PREFIX, TriggerMessageIngest } from './triggerMessageIngest.service.js';
import { TriggerPollGate } from './triggerPollGate.service.js';
import { TRIGGER_POLL_QUEUE, TriggerPollScheduler, type PollFunction, type PollMessage } from './triggerPollScheduler.service.js';

const VERTEX = 'queue-trigger';
const GRAPH = { nodes: [{ id: VERTEX, type: 'trigger', position: { x: 0, y: 0 }, data: {} }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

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

describe('queue trigger delivery — integration', () => {
  let moduleRef: TestingModule;
  let scheduler: TriggerPollScheduler;
  let redis: Redis;
  let orgRepo: Repository<Organization>;
  let userRepo: Repository<User>;
  let flowRepo: Repository<Flow>;
  let versionRepo: Repository<FlowVersion>;
  let triggerRepo: Repository<Trigger>;
  let runRepo: Repository<FlowRun>;
  let alertRepo: Repository<Alert>;
  const budgetGate = { assertCreditsAvailable: jest.fn().mockResolvedValue(undefined) };

  const pollQueue = { getJobSchedulers: jest.fn().mockResolvedValue([]), upsertJobScheduler: jest.fn().mockResolvedValue({}), removeJobScheduler: jest.fn().mockResolvedValue(true) };

  let organizationId: string;
  let userId: string;
  let flowId: string;
  let triggerId: string;

  /** What is still in the customer's queue. */
  let queue: PollMessage[];
  /** Simulates svc dying right after a run is committed: the acknowledgement is lost. */
  let loseAcknowledgements: boolean;
  const poll: PollFunction = async (_config, _creds, { onMessage }) => {
    for (const message of [...queue]) {
      try {
        await onMessage(message);
        if (!loseAcknowledgements) queue = queue.filter((m) => m !== message);
      } catch {
        // not acknowledged
      }
    }
    return { messages: [] };
  };

  beforeAll(async () => {
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot(dbCfg),
        TypeOrmModule.forRoot({ ...dbCfg, name: 'read' }),
        TypeOrmModule.forFeature(ENTITIES),
        TypeOrmModule.forFeature(ENTITIES, 'read'),
        EventEmitterModule.forRoot(),
        BullModule.forRoot({ connection: { url: process.env.REDIS_URL, maxRetriesPerRequest: null } }),
      ],
      providers: [
        KFEventEmitterV2,
        ArtifactValidationService,
        PayloadOffloadService,
        RunsEnqueueService,
        { provide: SHARED_REDIS_CLIENT, useValue: { publish: () => Promise.resolve(0) } },
        TriggerMessageIngest,
        TriggerPollGate,
        TriggerPollScheduler,
        AlertService,
        RunStatusAlertConsumer,
        { provide: BudgetGate, useValue: budgetGate },
        { provide: IB_REDIS_CLIENT, useValue: redis },
        { provide: ConnectorInstanceInternalService, useValue: {} },
        { provide: getQueueToken(TRIGGER_POLL_QUEUE), useValue: pollQueue },
      ],
    }).compile();
    // init() connects the @OnEvent handler that raises the alert.
    await moduleRef.init();

    scheduler = moduleRef.get(TriggerPollScheduler);
    scheduler.registerPollFunction('sqs', 'fake', poll);
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    userRepo = moduleRef.get(getRepositoryToken(User));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    versionRepo = moduleRef.get(getRepositoryToken(FlowVersion));
    triggerRepo = moduleRef.get(getRepositoryToken(Trigger));
    runRepo = moduleRef.get(getRepositoryToken(FlowRun));
    alertRepo = moduleRef.get(getRepositoryToken(Alert));
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken('read')));
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
    redis?.disconnect();
  });

  beforeEach(async () => {
    loseAcknowledgements = false;
    budgetGate.assertCreditsAvailable.mockReset().mockResolvedValue(undefined);
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    organizationId = (await orgRepo.save(orgRepo.create({ name: 'poll-org', slug: `poll-${unique}` }))).organizationId;
    userId = (await userRepo.save(userRepo.create({ emailOrUserName: `poll-${unique}@example.test`, name: 'Poll Tester', userVerified: true }))).userId;
    flowId = (await flowRepo.save(flowRepo.create({ organizationId, name: 'poll-flow', isActive: true }))).flowId;
    const { flowVersionId } = await versionRepo.save(versionRepo.create({ organizationId, flowId, versionNumber: 1, data: GRAPH, createdByUserId: userId, publishedAt: new Date() }));
    await flowRepo.update({ flowId, organizationId }, { publishedVersionId: flowVersionId, draftVersionId: flowVersionId });
    triggerId = (await triggerRepo.save(triggerRepo.create({ organizationId, flowId, vertexId: VERTEX, kind: TriggerKindENUM.POLLING, enabled: true, config: { vendor: 'sqs', componentName: 'fake' } }))).triggerId;
    queue = [
      { id: 'm1', body: { n: 1 } },
      { id: 'm2', body: { n: 2 } },
    ];
  });

  afterEach(async () => {
    await alertRepo.delete({ organizationId });
    await runRepo.delete({ flowId, organizationId });
    await triggerRepo.delete({ triggerId });
    await flowRepo.update({ flowId, organizationId }, { publishedVersionId: null, draftVersionId: null });
    await versionRepo.delete({ flowId });
    await flowRepo.delete({ flowId, organizationId });
    await userRepo.delete({ userId });
    await orgRepo.delete({ organizationId });
  });

  async function messagesWithRuns(): Promise<string[]> {
    const runs = await runRepo.find({ where: { triggerId, organizationId } });
    return runs.map((r) => (r.inputs as Record<string, { messageId: string }>)[VERTEX].messageId).sort();
  }

  it('creates one run per message and empties the queue', async () => {
    await scheduler.executePoll(triggerId, organizationId);
    expect(await messagesWithRuns()).toEqual(['m1', 'm2']);
    expect(queue).toEqual([]);
  });

  it('the poll of a trigger that is switched off or deleted removes its schedule; one that is on keeps it', async () => {
    await scheduler.syncSchedule(triggerId);
    expect(pollQueue.upsertJobScheduler).toHaveBeenCalledWith(triggerId, { every: 30_000 }, expect.objectContaining({ data: { triggerId, organizationId } }));
    expect(pollQueue.removeJobScheduler).not.toHaveBeenCalledWith(triggerId);

    await triggerRepo.update({ triggerId, organizationId }, { enabled: false });
    await scheduler.executePoll(triggerId, organizationId);
    expect(pollQueue.removeJobScheduler).toHaveBeenCalledWith(triggerId);

    pollQueue.removeJobScheduler.mockClear();
    await triggerRepo.update({ triggerId, organizationId }, { enabled: true });
    await flowRepo.softDelete({ flowId, organizationId });
    await scheduler.syncSchedule(triggerId);
    expect(pollQueue.removeJobScheduler).toHaveBeenCalledWith(triggerId);
    await flowRepo.restore({ flowId, organizationId });
  });

  it('a disabled flow keeps its messages; they run once it is enabled again', async () => {
    await flowRepo.update({ flowId, organizationId }, { isActive: false });
    await scheduler.executePoll(triggerId, organizationId);
    expect(await messagesWithRuns()).toEqual([]);
    expect(queue).toHaveLength(2);

    await flowRepo.update({ flowId, organizationId }, { isActive: true });
    await scheduler.executePoll(triggerId, organizationId);
    expect(await messagesWithRuns()).toEqual(['m1', 'm2']);
    expect(queue).toEqual([]);
  });

  it('an inactive organization and exhausted credits keep the messages too', async () => {
    await orgRepo.update({ organizationId }, { isActive: false });
    await scheduler.executePoll(triggerId, organizationId);
    await orgRepo.update({ organizationId }, { isActive: true });
    budgetGate.assertCreditsAvailable.mockRejectedValueOnce(new BudgetExceededException({ blockedBy: 'CREDITS' } as never));
    await scheduler.executePoll(triggerId, organizationId);
    expect(await messagesWithRuns()).toEqual([]);
    expect(queue).toHaveLength(2);
  });

  it('a crash between the run and the acknowledgement does not create a second run', async () => {
    loseAcknowledgements = true;
    await scheduler.executePoll(triggerId, organizationId);
    expect(queue).toHaveLength(2);

    loseAcknowledgements = false;
    await scheduler.executePoll(triggerId, organizationId);
    expect(await messagesWithRuns()).toEqual(['m1', 'm2']);
    expect(queue).toEqual([]);
  });

  it('a crash before the commit does not lose the message', async () => {
    // What a pod leaves behind when it dies between reserving the id and the commit.
    await redis.set(`${POLL_DEDUP_KEY_PREFIX}${triggerId}:m1`, '01890000-0000-7000-8000-000000000001', 'EX', 60);
    await scheduler.executePoll(triggerId, organizationId);
    expect(await messagesWithRuns()).toEqual(['m1', 'm2']);
    expect(queue).toEqual([]);
  });

  it('two pods that receive the same messages at once create one run each', async () => {
    const both = [...queue];
    const other: PollFunction = async (_c, _cr, { onMessage }) => {
      await Promise.all(both.map((m) => onMessage(m)));
      return { messages: [] };
    };
    scheduler.registerPollFunction('sqs', 'concurrent', other);
    await triggerRepo.update({ triggerId }, { config: { vendor: 'sqs', componentName: 'concurrent' } });
    await Promise.all(Array.from({ length: 6 }, () => scheduler.executePoll(triggerId, organizationId)));
    expect(await messagesWithRuns()).toEqual(['m1', 'm2']);
  });

  // The test above rarely hits the window between the existence check and the
  // commit. This one holds it open.
  it('a second delivery waits for the open transaction of the first and then finds its run', async () => {
    const ds = moduleRef.get<DataSource>(getDataSourceToken());
    const enqueue = moduleRef.get(RunsEnqueueService);
    const { publishedVersionId } = await flowRepo.findOneByOrFail({ flowId, organizationId });
    const flowRunId = uuidv7();
    const input: KickoffTransactionInput = {
      organizationId,
      flowId,
      flowRunId,
      flowVersionId: publishedVersionId!,
      flowSnapshot: GRAPH,
      triggeredBy: RunTriggerENUM.POLLING,
      triggerId,
      inputs: { [VERTEX]: { messageId: 'm1', body: {} } },
      priorityTier: RunPriorityTierENUM.DEFAULT,
      maxRetries: 3,
    };

    let commitFirst!: () => void;
    const mayCommit = new Promise<void>((resolve) => (commitFirst = resolve));
    let firstInserted!: () => void;
    const inserted = new Promise<void>((resolve) => (firstInserted = resolve));
    const first = ds.transaction(async (em) => {
      await enqueue.kickoffWithinTransaction(em, input);
      firstInserted();
      await mayCommit;
    });
    await Promise.race([inserted, first]);
    const second = ds
      .transaction((em) => enqueue.kickoffWithinTransaction(em, input))
      .then(
        () => 'CREATED',
        (err: Error) => err.name,
      );
    await new Promise((resolve) => setTimeout(resolve, 300));
    commitFirst();
    await first;

    expect(await second).toBe('RunAlreadyExistsError');
    expect(await runRepo.countBy({ flowRunId, organizationId })).toBe(1);
  });

  it('a message Postgres rejects stays in the queue, is reported once, and does not hold up the others', async () => {
    // jsonb cannot store U+0000, so no run can ever be created for this one.
    queue = [
      { id: 'poison', body: { text: 'a\u0000b' } },
      { id: 'good', body: {} },
    ];
    for (let i = 0; i < 4; i++) await scheduler.executePoll(triggerId, organizationId);

    expect(await messagesWithRuns()).toEqual(['good']);
    expect(queue.map((m) => m.id)).toEqual(['poison']);
    // The event handler is not awaited by the emitter.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const alerts = await alertRepo.find({ where: { organizationId } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].sourceId).toBe(flowId);
    expect(alerts[0].body).toContain('poison was delivered 4 times');
  });
});
