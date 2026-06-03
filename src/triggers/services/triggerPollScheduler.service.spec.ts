/**
 * RunsEnqueueService and ConnectorInstanceInternalService are mocked at module
 * level with factory functions because their transitive deps
 * (@kineticflux/runner → @octokit/rest) are pure-ESM and cannot be required
 * by Jest's CommonJS transform pipeline.
 *
 * Under native ESM, jest.unstable_mockModule + dynamic import is used so that
 * mocks are registered before the SUT is imported.
 */
import { jest as jestEsm } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { Repository } from 'typeorm';
import { Trigger, TriggerKindENUM, TriggerPollCursor } from '@kineticflux/shared-dto';
import { RunTriggerENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { PollFunction, TriggerPollScheduler as TriggerPollSchedulerType } from './triggerPollScheduler.service.js';

// Under jest ESM + ts-jest, jest.unstable_mockModule for relative-path modules
// must use absolute paths (file:// URL) because jest resolves relative specifiers
// from the setup-file context, not from the spec file.  We construct the
// absolute path at spec-evaluation time via import.meta.url so the URL is
// always correct regardless of where jest resolves from.
jestEsm.unstable_mockModule(new URL('../../runs/services/runsEnqueue.service.ts', import.meta.url).href, () => ({ RunsEnqueueService: jest.fn() }));
jestEsm.unstable_mockModule(new URL('../../connectors/internal/connectorInstanceInternal.service.ts', import.meta.url).href, () => ({ ConnectorInstanceInternalService: jest.fn() }));

const { TriggerPollScheduler, TRIGGER_POLL_QUEUE } = await import('./triggerPollScheduler.service.js');
const { RunsEnqueueService: RunsEnqueueServiceCls } = await import('../../runs/services/runsEnqueue.service.js');
const { ConnectorInstanceInternalService: ConnectorInstanceInternalServiceCls } = await import('../../connectors/internal/connectorInstanceInternal.service.js');
const { KFEventEmitterV2: KFEventEmitterV2Cls } = await import('../../shared/events/kfEventEmitterV2.service.js');

const ORG_A = '11111111-1111-1111-1111-111111111111';
const TRIGGER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const VERTEX_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CONNECTOR_INSTANCE_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG_A,
    flowId: FLOW_ID,
    vertexId: VERTEX_ID,
    kind: TriggerKindENUM.POLLING,
    enabled: true,
    config: {
      vendor: 'sqs',
      componentName: 'SqsReceiveMessages',
      connectorInstanceId: CONNECTOR_INSTANCE_ID,
    },
    name: null,
    signingSecretRefId: null,
    pollingSecretRefId: null,
    lastTriggeredAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Trigger;
}

describe('TriggerPollScheduler', () => {
  let scheduler: TriggerPollSchedulerType;

  let triggersRead: jest.Mocked<Pick<Repository<Trigger>, 'find' | 'findOne' | 'createQueryBuilder'>>;
  let triggersWrite: jest.Mocked<Pick<Repository<Trigger>, 'save'>>;
  let cursorsRead: jest.Mocked<Pick<Repository<TriggerPollCursor>, 'findOne'>>;
  let cursorsWrite: jest.Mocked<Pick<Repository<TriggerPollCursor>, 'upsert'>>;
  // `add(name, data, opts)` — opts carries the BullMQ repeat config the clamp
  // tests assert on; type the args so `mock.calls[i][2]` is typed, not `any`.
  type AddOpts = { repeat?: { every: number } };
  let pollQueue: {
    add: jest.Mock<unknown, [string, Record<string, unknown>, AddOpts]>;
    getRepeatableJobs: jest.Mock;
    removeRepeatableByKey: jest.Mock;
    client: Promise<{ set: jest.Mock; del: jest.Mock }>;
  };
  let redisClient: { set: jest.Mock; del: jest.Mock };
  let enqueueService: jest.Mocked<Pick<RunsEnqueueService, 'enqueue'>>;
  let connectorInternal: jest.Mocked<Pick<ConnectorInstanceInternalService, 'resolveCredentialsEnvelope'>>;
  let events: jest.Mocked<Pick<KFEventEmitterV2, 'sendMessage'>>;

  // QueryBuilder mock used for reconcileRepeatableJobs
  const mockQb = {
    comment: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue([]),
  };

  beforeEach(async () => {
    triggersRead = {
      find: jest.fn(),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(mockQb),
    };

    triggersWrite = { save: jest.fn() };
    cursorsRead = { findOne: jest.fn().mockResolvedValue(null) };
    cursorsWrite = { upsert: jest.fn() };

    // Default: SET NX returns 'OK' (first time seen) for every message.
    redisClient = {
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    };
    pollQueue = {
      add: jest.fn<Promise<unknown>, [string, Record<string, unknown>, AddOpts]>().mockResolvedValue({}),
      getRepeatableJobs: jest.fn().mockResolvedValue([]),
      removeRepeatableByKey: jest.fn().mockResolvedValue(undefined),
      client: Promise.resolve(redisClient),
    };

    enqueueService = { enqueue: jest.fn().mockResolvedValue({ flowRunId: 'run-1', status: 'QUEUED', enqueuedAt: new Date() }) };
    connectorInternal = { resolveCredentialsEnvelope: jest.fn().mockResolvedValue({ authType: 'API_KEY', creds: { apiKey: 'test-key' } }) };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    const module = await Test.createTestingModule({
      providers: [
        TriggerPollScheduler,
        { provide: getRepositoryToken(Trigger, 'read'), useValue: triggersRead },
        { provide: getRepositoryToken(Trigger), useValue: triggersWrite },
        { provide: getRepositoryToken(TriggerPollCursor, 'read'), useValue: cursorsRead },
        { provide: getRepositoryToken(TriggerPollCursor), useValue: cursorsWrite },
        { provide: getQueueToken(TRIGGER_POLL_QUEUE), useValue: pollQueue },
        { provide: RunsEnqueueServiceCls, useValue: enqueueService },
        { provide: ConnectorInstanceInternalServiceCls, useValue: connectorInternal },
        { provide: KFEventEmitterV2Cls, useValue: events },
      ],
    }).compile();

    scheduler = module.get<TriggerPollSchedulerType>(TriggerPollScheduler);

    // Clear mocks between tests.
    jest.clearAllMocks();
    triggersRead.createQueryBuilder = jest.fn().mockReturnValue(mockQb);
    mockQb.getRawMany.mockResolvedValue([]);
    redisClient.set.mockResolvedValue('OK');
    redisClient.del.mockResolvedValue(1);
  });

  describe('onApplicationBootstrap / reconcileRepeatableJobs', () => {
    it('adds a repeatable job for each active POLLING trigger not yet in queue', async () => {
      mockQb.getRawMany.mockResolvedValue([{ trigger_triggerId: TRIGGER_ID, trigger_organizationId: ORG_A, trigger_config: { pollIntervalMs: 60000 } }]);
      pollQueue.getRepeatableJobs.mockResolvedValue([]);

      await scheduler.onApplicationBootstrap();

      expect(pollQueue.add).toHaveBeenCalledWith(TRIGGER_ID, { triggerId: TRIGGER_ID, organizationId: ORG_A }, expect.objectContaining({ repeat: { every: 60000 } }));
    });

    it('removes orphaned repeatable jobs for triggers no longer active', async () => {
      mockQb.getRawMany.mockResolvedValue([]); // no active triggers
      pollQueue.getRepeatableJobs.mockResolvedValue([{ name: TRIGGER_ID, key: 'orphan-key', every: '30000' }]);

      await scheduler.onApplicationBootstrap();

      expect(pollQueue.removeRepeatableByKey).toHaveBeenCalledWith('orphan-key');
      expect(pollQueue.add).not.toHaveBeenCalled();
    });

    it('skips adding a job when the trigger already has a repeatable job', async () => {
      mockQb.getRawMany.mockResolvedValue([{ trigger_triggerId: TRIGGER_ID, trigger_organizationId: ORG_A, trigger_config: {} }]);
      pollQueue.getRepeatableJobs.mockResolvedValue([{ name: TRIGGER_ID, key: 'existing-key', every: '30000' }]);

      await scheduler.onApplicationBootstrap();

      expect(pollQueue.add).not.toHaveBeenCalled();
      expect(pollQueue.removeRepeatableByKey).not.toHaveBeenCalled();
    });

    it('uses org-scoped query with POLLING kind filter and enabled=true', async () => {
      await scheduler.onApplicationBootstrap();

      // The query builder chain must include flow IS NULL join, kind=POLLING, and enabled=true.
      expect(mockQb.innerJoin).toHaveBeenCalledWith(expect.anything(), 'flow', expect.stringContaining('deletedDate IS NULL'));
      expect(mockQb.where).toHaveBeenCalledWith('trigger.kind = :kind', { kind: TriggerKindENUM.POLLING });
      expect(mockQb.andWhere).toHaveBeenCalledWith('trigger.enabled = true');
    });
  });

  describe('scheduleTrigger', () => {
    it('adds a repeatable job and emits trigger.poll_scheduled event', async () => {
      await scheduler.scheduleTrigger({
        triggerId: TRIGGER_ID,
        organizationId: ORG_A,
        config: { pollIntervalMs: 15000 },
      });

      expect(pollQueue.add).toHaveBeenCalledWith(TRIGGER_ID, { triggerId: TRIGGER_ID, organizationId: ORG_A }, expect.objectContaining({ repeat: { every: 15000 } }));
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.poll_scheduled', {
        triggerId: TRIGGER_ID,
        organizationId: ORG_A,
      });
    });

    it('clamps pollIntervalMs below MIN to 10 000 ms', async () => {
      await scheduler.scheduleTrigger({ triggerId: TRIGGER_ID, organizationId: ORG_A, config: { pollIntervalMs: 1000 } });

      const call = pollQueue.add.mock.calls[0];
      expect(call[2].repeat?.every).toBe(10_000);
    });

    it('clamps pollIntervalMs above MAX to 300 000 ms', async () => {
      await scheduler.scheduleTrigger({ triggerId: TRIGGER_ID, organizationId: ORG_A, config: { pollIntervalMs: 999999 } });

      const call = pollQueue.add.mock.calls[0];
      expect((call[2] as { repeat: { every: number } }).repeat.every).toBe(300_000);
    });
  });

  describe('unscheduleTrigger', () => {
    it('removes the repeatable job and emits trigger.poll_unscheduled event', async () => {
      pollQueue.getRepeatableJobs.mockResolvedValue([{ name: TRIGGER_ID, key: 'job-key', every: '30000' }]);

      await scheduler.unscheduleTrigger(TRIGGER_ID);

      expect(pollQueue.removeRepeatableByKey).toHaveBeenCalledWith('job-key');
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.poll_unscheduled', { triggerId: TRIGGER_ID });
    });

    it('emits event even when no job exists for the trigger', async () => {
      pollQueue.getRepeatableJobs.mockResolvedValue([]);

      await scheduler.unscheduleTrigger(TRIGGER_ID);

      expect(pollQueue.removeRepeatableByKey).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.poll_unscheduled', { triggerId: TRIGGER_ID });
    });
  });

  describe('executePoll', () => {
    const mockPollFn: PollFunction = jest.fn();

    beforeEach(() => {
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [], nextCursor: undefined });
    });

    it('loads trigger with org-scoping (includes organizationId in where clause)', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(null); // trigger not found

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      const findOneArg = triggersRead.findOne.mock.calls[0][0];
      expect(findOneArg.where).toMatchObject({ triggerId: TRIGGER_ID, organizationId: ORG_A });
    });

    it('returns early when trigger not found', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(null);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(enqueueService.enqueue).not.toHaveBeenCalled();
    });

    it('returns early when no poll function registered for vendor.componentName', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      // No poll function registered

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(enqueueService.enqueue).not.toHaveBeenCalled();
      expect(cursorsWrite.upsert).not.toHaveBeenCalled();
    });

    it('happy path: enqueues flow runs for each message and updates cursor', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue({ cursorValue: 'cursor-v1' });

      const pollResult = {
        messages: [
          { id: 'msg-1', body: { key: 'value' }, metadata: { queue: 'my-queue' } },
          { id: 'msg-2', body: { key: 'value2' } },
        ],
        nextCursor: 'cursor-v2',
      };
      (mockPollFn as jest.Mock).mockResolvedValue(pollResult);
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      // Credentials resolved — scoped to the trigger's org (G2)
      expect(connectorInternal.resolveCredentialsEnvelope).toHaveBeenCalledWith(CONNECTOR_INSTANCE_ID, ORG_A);

      // Poll function called with config and opts (signal + cursor)
      const pollArgs = (mockPollFn as jest.MockedFunction<PollFunction>).mock.calls[0];
      expect(pollArgs[0]).toMatchObject({ vendor: 'sqs', componentName: 'SqsReceiveMessages' });
      expect(pollArgs[2].cursor).toBe('cursor-v1');
      expect(pollArgs[2].signal).toBeInstanceOf(AbortSignal);

      // Two flow runs enqueued
      expect(enqueueService.enqueue).toHaveBeenCalledTimes(2);
      expect(enqueueService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_A,
          flowId: FLOW_ID,
          triggeredBy: RunTriggerENUM.POLLING,
          triggerId: TRIGGER_ID,
        }),
      );

      // Cursor updated
      expect(cursorsWrite.upsert).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, cursorValue: 'cursor-v2' }, ['triggerId']);
    });

    it('empty poll result: does not enqueue runs and does not update cursor', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [], nextCursor: undefined });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(enqueueService.enqueue).not.toHaveBeenCalled();
      expect(cursorsWrite.upsert).not.toHaveBeenCalled();
    });

    it('calls poll fn with undefined cursor when no cursor row exists', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      const pollArgs = (mockPollFn as jest.MockedFunction<PollFunction>).mock.calls[0];
      expect(pollArgs[2].cursor).toBeUndefined();
      expect(pollArgs[2].signal).toBeInstanceOf(AbortSignal);
    });

    it('does not re-throw when poll function throws — logs and returns', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockRejectedValue(new Error('vendor API down'));
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await expect(scheduler.executePoll(TRIGGER_ID, ORG_A)).resolves.toBeUndefined();
      expect(enqueueService.enqueue).not.toHaveBeenCalled();
    });

    it('dedups per-message: a re-fetched message (SET NX miss) is not re-enqueued', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({
        messages: [
          { id: 'm1', body: {} },
          { id: 'm2', body: {} },
        ],
      });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      // First poll: both messages are new (SET NX => 'OK').
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      // Second poll re-fetches the same two messages: SET NX now misses (null).
      redisClient.set.mockResolvedValue(null);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      // 2 enqueues total across both polls, not 4.
      expect(enqueueService.enqueue).toHaveBeenCalledTimes(2);
    });

    it('claims a per-(trigger,message) dedup key with NX + TTL before enqueue', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(redisClient.set).toHaveBeenCalledWith(expect.stringContaining(`${TRIGGER_ID}:m1`), '1', 'EX', expect.any(Number), 'NX');
    });

    it('releases the dedup marker when enqueue fails so the next poll can retry', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }] });
      enqueueService.enqueue = jest.fn().mockRejectedValue(new Error('budget exceeded'));
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(redisClient.del).toHaveBeenCalledWith(expect.stringContaining(`${TRIGGER_ID}:m1`));
    });

    // M22: a failed enqueue must hold the cursor. Advancing past the failed
    // message would make the next poll start after it, so it is never
    // re-delivered despite the dedup marker being released.
    it('does NOT advance the cursor when an enqueue fails, even if nextCursor is present', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }], nextCursor: 'cursor-v2' });
      enqueueService.enqueue = jest.fn().mockRejectedValue(new Error('budget exceeded'));
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).not.toHaveBeenCalled();
    });

    it('advances the cursor when every enqueue succeeds (M22 happy path)', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }], nextCursor: 'cursor-v2' });
      enqueueService.enqueue = jest.fn().mockResolvedValue(undefined);
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, cursorValue: 'cursor-v2' }, ['triggerId']);
    });

    it('enqueues anyway (at-least-once) when the dedup check itself errors', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }] });
      redisClient.set.mockRejectedValue(new Error('redis down'));
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(enqueueService.enqueue).toHaveBeenCalledTimes(1);
    });

    it('does not update cursor when nextCursor is absent', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'msg-1', body: {} }] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).not.toHaveBeenCalled();
    });
  });

  describe('registerPollFunction', () => {
    it('stores the function under vendor.componentName key', () => {
      const fn: PollFunction = jest.fn();
      scheduler.registerPollFunction('kafka', 'KafkaConsume', fn);

      // Indirectly verify by running executePoll and confirming fn is called.
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger({ config: { vendor: 'kafka', componentName: 'KafkaConsume' } }));
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (fn as jest.Mock).mockResolvedValue({ messages: [] });

      return scheduler.executePoll(TRIGGER_ID, ORG_A).then(() => {
        expect(fn).toHaveBeenCalled();
      });
    });
  });
});
