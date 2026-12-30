/**
 * ConnectorInstanceInternalService is mocked at module level with a factory
 * function because its transitive deps (@kineticflux/runner → @octokit/rest)
 * are pure-ESM and cannot be required by Jest's CommonJS transform pipeline.
 *
 * Under native ESM, jest.unstable_mockModule + dynamic import is used so that
 * mocks are registered before the SUT is imported.
 */
import { jest as jestEsm } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { type EntityManager, Repository } from 'typeorm';
import { Trigger, TriggerKindENUM, TriggerPollCursor } from '@kineticflux/shared-dto';
import { RunTriggerENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { TriggerMessageIngest } from './triggerMessageIngest.service.js';
import type { TriggerPollGate } from './triggerPollGate.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { PollFunction, PollOptions, PollResult, TriggerPollScheduler as TriggerPollSchedulerType } from './triggerPollScheduler.service.js';

// Under jest ESM + ts-jest, jest.unstable_mockModule for relative-path modules
// must use absolute paths (file:// URL) because jest resolves relative specifiers
// from the setup-file context, not from the spec file.  We construct the
// absolute path at spec-evaluation time via import.meta.url so the URL is
// always correct regardless of where jest resolves from.
jestEsm.unstable_mockModule(new URL('../../connectors/internal/connectorInstanceInternal.service.ts', import.meta.url).href, () => ({ ConnectorInstanceInternalService: jest.fn() }));

const { TriggerPollScheduler, TRIGGER_POLL_QUEUE } = await import('./triggerPollScheduler.service.js');
const { ConnectorInstanceInternalService: ConnectorInstanceInternalServiceCls } = await import('../../connectors/internal/connectorInstanceInternal.service.js');
const { KFEventEmitterV2: KFEventEmitterV2Cls } = await import('../../shared/events/kfEventEmitterV2.service.js');
const { TriggerMessageIngest: TriggerMessageIngestCls } = await import('./triggerMessageIngest.service.js');
const { TriggerPollGate: TriggerPollGateCls } = await import('./triggerPollGate.service.js');
const { RunsEnqueueService: RunsEnqueueServiceCls } = await import('../../runs/services/runsEnqueue.service.js');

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

  let triggersRead: jest.Mocked<Pick<Repository<Trigger>, 'find' | 'findOne' | 'createQueryBuilder' | 'manager'>>;
  let triggersWrite: jest.Mocked<Pick<Repository<Trigger>, 'save' | 'createQueryBuilder'>>;
  let cursorsRead: jest.Mocked<Pick<Repository<TriggerPollCursor>, 'findOne'>>;
  let cursorsWrite: jest.Mocked<Pick<Repository<TriggerPollCursor>, 'upsert'>>;
  let pollQueue: {
    upsertJobScheduler: jest.Mock;
    removeJobScheduler: jest.Mock;
    getJobSchedulers: jest.Mock;
  };
  let connectorInternal: jest.Mocked<Pick<ConnectorInstanceInternalService, 'resolveCredentialsEnvelope'>>;
  let events: jest.Mocked<Pick<KFEventEmitterV2, 'sendMessage'>>;
  let ingestService: jest.Mocked<Pick<TriggerMessageIngest, 'ingest' | 'countUnsettledDelivery'>>;
  let enqueueService: jest.Mocked<Pick<RunsEnqueueService, 'messageTriggerBlockReason'>>;
  let gate: jest.Mocked<Pick<TriggerPollGate, 'allowance' | 'pause'>>;

  // QueryBuilder mock used for reconcileSchedules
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
      // The organization is active.
      manager: { existsBy: jest.fn().mockResolvedValue(true) } as unknown as EntityManager,
    };

    triggersWrite = { save: jest.fn(), createQueryBuilder: jest.fn().mockReturnValue(mockQb) };
    cursorsRead = { findOne: jest.fn().mockResolvedValue(null) };
    cursorsWrite = { upsert: jest.fn() };

    pollQueue = {
      upsertJobScheduler: jest.fn().mockResolvedValue({}),
      removeJobScheduler: jest.fn().mockResolvedValue(true),
      getJobSchedulers: jest.fn().mockResolvedValue([]),
    };

    connectorInternal = { resolveCredentialsEnvelope: jest.fn().mockResolvedValue({ authType: 'API_KEY', creds: { apiKey: 'test-key' } }) };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    // Default: every message ingest succeeds. The dedup/enqueue-failure
    // semantics behind this outcome are unit-tested in TriggerMessageIngest's
    // own spec — here we only assert the scheduler delegates correctly and
    // reacts correctly to ENQUEUED / DUPLICATE / rejection.
    ingestService = { ingest: jest.fn().mockResolvedValue('ENQUEUED'), countUnsettledDelivery: jest.fn().mockResolvedValue(1) };
    enqueueService = { messageTriggerBlockReason: jest.fn().mockResolvedValue(null) };
    gate = { allowance: jest.fn().mockResolvedValue({ paused: false, oneAtATime: false }), pause: jest.fn().mockResolvedValue(undefined) };

    const module = await Test.createTestingModule({
      providers: [
        TriggerPollScheduler,
        { provide: getRepositoryToken(Trigger, 'read'), useValue: triggersRead },
        { provide: getRepositoryToken(Trigger), useValue: triggersWrite },
        { provide: getRepositoryToken(TriggerPollCursor, 'read'), useValue: cursorsRead },
        { provide: getRepositoryToken(TriggerPollCursor), useValue: cursorsWrite },
        { provide: getQueueToken(TRIGGER_POLL_QUEUE), useValue: pollQueue },
        { provide: ConnectorInstanceInternalServiceCls, useValue: connectorInternal },
        { provide: KFEventEmitterV2Cls, useValue: events },
        { provide: TriggerMessageIngestCls, useValue: ingestService },
        { provide: RunsEnqueueServiceCls, useValue: enqueueService },
        { provide: TriggerPollGateCls, useValue: gate },
      ],
    }).compile();

    scheduler = module.get<TriggerPollSchedulerType>(TriggerPollScheduler);

    // Clear mocks between tests.
    jest.clearAllMocks();
    triggersRead.createQueryBuilder = jest.fn().mockReturnValue(mockQb);
    triggersWrite.createQueryBuilder = jest.fn().mockReturnValue(mockQb);
    mockQb.getRawMany.mockResolvedValue([]);
    ingestService.ingest.mockResolvedValue('ENQUEUED');
  });

  describe('onApplicationBootstrap / reconcileSchedules', () => {
    it('schedules each active POLLING trigger not yet in the queue', async () => {
      mockQb.getRawMany.mockResolvedValue([{ trigger_triggerId: TRIGGER_ID, trigger_organizationId: ORG_A, trigger_config: { pollIntervalMs: 60000 } }]);
      pollQueue.getJobSchedulers.mockResolvedValue([]);

      await scheduler.onApplicationBootstrap();

      expect(pollQueue.upsertJobScheduler).toHaveBeenCalledWith(TRIGGER_ID, { every: 60_000 }, { name: TRIGGER_ID, data: { triggerId: TRIGGER_ID, organizationId: ORG_A }, opts: { removeOnComplete: { age: 3600 }, removeOnFail: { age: 86400 } } });
    });

    it('removes the schedules of triggers no longer active, new and old', async () => {
      mockQb.getRawMany.mockResolvedValue([]); // no active triggers
      pollQueue.getJobSchedulers.mockResolvedValue([{ name: TRIGGER_ID, key: 'orphan-key', every: '30000' }]);

      await scheduler.onApplicationBootstrap();

      expect(pollQueue.removeJobScheduler).toHaveBeenCalledWith('orphan-key');
      expect(pollQueue.removeJobScheduler).toHaveBeenCalledWith(TRIGGER_ID);
      expect(pollQueue.upsertJobScheduler).not.toHaveBeenCalled();
    });

    it('leaves a schedule alone that is as it should be', async () => {
      mockQb.getRawMany.mockResolvedValue([{ trigger_triggerId: TRIGGER_ID, trigger_organizationId: ORG_A, trigger_config: {} }]);
      pollQueue.getJobSchedulers.mockResolvedValue([{ name: TRIGGER_ID, key: TRIGGER_ID, every: 30_000 }]);

      await scheduler.onApplicationBootstrap();

      expect(pollQueue.upsertJobScheduler).not.toHaveBeenCalled();
      expect(pollQueue.removeJobScheduler).not.toHaveBeenCalled();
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
    it('schedules the polls and emits trigger.poll_scheduled event', async () => {
      await scheduler.scheduleTrigger({
        triggerId: TRIGGER_ID,
        organizationId: ORG_A,
        config: { pollIntervalMs: 15000 },
      });

      expect(pollQueue.upsertJobScheduler).toHaveBeenCalledWith(TRIGGER_ID, { every: 15_000 }, { name: TRIGGER_ID, data: { triggerId: TRIGGER_ID, organizationId: ORG_A }, opts: { removeOnComplete: { age: 3600 }, removeOnFail: { age: 86400 } } });
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.poll_scheduled', {
        triggerId: TRIGGER_ID,
        organizationId: ORG_A,
      });
    });

    it('clamps pollIntervalMs below MIN to 10 000 ms', async () => {
      await scheduler.scheduleTrigger({ triggerId: TRIGGER_ID, organizationId: ORG_A, config: { pollIntervalMs: 1000 } });

      expect(pollQueue.upsertJobScheduler).toHaveBeenCalledWith(TRIGGER_ID, { every: 10_000 }, expect.anything());
    });

    it('clamps pollIntervalMs above MAX to 300 000 ms', async () => {
      await scheduler.scheduleTrigger({ triggerId: TRIGGER_ID, organizationId: ORG_A, config: { pollIntervalMs: 999999 } });

      expect(pollQueue.upsertJobScheduler).toHaveBeenCalledWith(TRIGGER_ID, { every: 300_000 }, expect.anything());
    });
  });

  describe('unscheduleTrigger', () => {
    it('removes the schedule, and an old one, and emits trigger.poll_unscheduled event', async () => {
      pollQueue.getJobSchedulers.mockResolvedValue([{ name: TRIGGER_ID, key: 'job-key', every: '30000' }]);

      await scheduler.unscheduleTrigger(TRIGGER_ID);

      expect(pollQueue.removeJobScheduler).toHaveBeenCalledWith('job-key');
      expect(pollQueue.removeJobScheduler).toHaveBeenCalledWith(TRIGGER_ID);
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.poll_unscheduled', { triggerId: TRIGGER_ID });
    });

    it('emits event even when no job exists for the trigger', async () => {
      pollQueue.getJobSchedulers.mockResolvedValue([]);

      await scheduler.unscheduleTrigger(TRIGGER_ID);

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

      expect(ingestService.ingest).not.toHaveBeenCalled();
    });

    it('returns early when no poll function registered for vendor.componentName', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      // No poll function registered

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(ingestService.ingest).not.toHaveBeenCalled();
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

      // Two messages delegated to the shared ingest path, one per message.
      expect(ingestService.ingest).toHaveBeenCalledTimes(2);
      expect(ingestService.ingest).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, flowId: FLOW_ID, vertexId: VERTEX_ID }, pollResult.messages[0], RunTriggerENUM.POLLING);
      expect(ingestService.ingest).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, flowId: FLOW_ID, vertexId: VERTEX_ID }, pollResult.messages[1], RunTriggerENUM.POLLING);

      // Cursor updated
      expect(cursorsWrite.upsert).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, cursorValue: 'cursor-v2' }, ['triggerId']);
    });

    it('empty poll result: does not enqueue runs and does not update cursor', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [], nextCursor: undefined });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(ingestService.ingest).not.toHaveBeenCalled();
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
      expect(ingestService.ingest).not.toHaveBeenCalled();
    });

    it('delegates each message to TriggerMessageIngest with the trigger ref and RunTriggerENUM.POLLING', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(ingestService.ingest).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, flowId: FLOW_ID, vertexId: VERTEX_ID }, { id: 'm1', body: {} }, RunTriggerENUM.POLLING);
    });

    it('does not treat a DUPLICATE outcome from ingest as a failure (cursor still advances)', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }], nextCursor: 'cursor-v2' });
      ingestService.ingest.mockResolvedValue('DUPLICATE');
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, cursorValue: 'cursor-v2' }, ['triggerId']);
    });

    // M22: a failed enqueue (surfaced here as ingest() rejecting) must hold
    // the cursor. Advancing past the failed message would make the next poll
    // start after it, so it is never re-delivered.
    it('does NOT advance the cursor when ingest fails, even if nextCursor is present', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }], nextCursor: 'cursor-v2' });
      ingestService.ingest.mockRejectedValue(new Error('budget exceeded'));
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).not.toHaveBeenCalled();
    });

    // svc-906-02: an empty poll holds one of the organization's 4 places. At 20 s each
    // a message in one of 100 quiet queues waited for minutes.
    it.each([
      ['one trigger', Array(1).fill(30_000), 0, 20],
      ['five triggers: 24 s each would fit', Array(5).fill(30_000), 0, 20],
      ['eight', Array(8).fill(30_000), 0, 13],
      ['twenty', Array(20).fill(30_000), 0, 4],
      ['a hundred: never less than a real long poll', Array(100).fill(30_000), 0, 1],
      ['twenty that poll rarely', Array(20).fill(300_000), 0, 20],
      ['twenty with the default interval', Array(20).fill(undefined), 0, 4],
      ['few, but this one waited longer than its interval, because others hang', Array(5).fill(30_000), 31_000, 1],
    ])('lets an empty poll wait only as long as every poll of the organization fits into its interval: %s', async (_name, intervals: Array<number | undefined>, waitedMs, expected) => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      mockQb.getRawMany.mockResolvedValue(intervals.map((pollIntervalMs) => ({ trigger_config: { pollIntervalMs } })));
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A, waitedMs);

      expect((mockPollFn as jest.Mock<unknown, [unknown, unknown, PollOptions]>).mock.calls[0][2].maxWaitSeconds).toBe(expected);
      if (waitedMs === 0) expect(mockQb.where).toHaveBeenCalledWith('trigger.organizationId = :organizationId', { organizationId: ORG_A });
    });

    it('polls with a short wait when the triggers cannot be counted', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      mockQb.getRawMany.mockRejectedValue(new Error('db down'));
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect((mockPollFn as jest.Mock<unknown, [unknown, unknown, PollOptions]>).mock.calls[0][2].maxWaitSeconds).toBe(1);
    });

    // Pub/Sub: a message handed over through onMessage stays in its subscription, so
    // the cursor cannot skip it. It notes that the subscription has ordering keys, and
    // the poll in which a message of a key fails is the one that must not forget it.
    it('advances the cursor when a message handed over through onMessage failed', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      ingestService.ingest.mockRejectedValue(new Error('poison'));
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', async (_c, _cr, { onMessage }) => {
        await onMessage({ id: 'm1', body: {} }).catch(() => undefined);
        return { messages: [], nextCursor: 'ordering-keys:s' };
      });

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, cursorValue: 'ordering-keys:s' }, ['triggerId']);
    });

    it('advances the cursor when every ingest call succeeds (M22 happy path)', async () => {
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      cursorsRead.findOne = jest.fn().mockResolvedValue(null);
      (mockPollFn as jest.Mock).mockResolvedValue({ messages: [{ id: 'm1', body: {} }], nextCursor: 'cursor-v2' });
      ingestService.ingest.mockResolvedValue('ENQUEUED');
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', mockPollFn);

      await scheduler.executePoll(TRIGGER_ID, ORG_A);

      expect(cursorsWrite.upsert).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, cursorValue: 'cursor-v2' }, ['triggerId']);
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

  // runner-128-02, runner-110-01, runner-155-01: the broker may drop a message
  // only when its run exists. This stands in for SQS and Pub/Sub: it keeps every
  // message until the dispatcher's onMessage resolved for it.
  describe('executePoll with a source that acknowledges messages', () => {
    let queue: string[];
    let received: number;
    const brokerPoll: PollFunction = async (_config, _creds, { onMessage }) => {
      received++;
      for (const id of [...queue]) {
        try {
          await onMessage({ id, body: { id } });
          queue = queue.filter((m) => m !== id);
        } catch {
          // stays in the queue
        }
      }
      return { messages: [] };
    };

    beforeEach(() => {
      queue = ['m1', 'm2', 'm3'];
      received = 0;
      triggersRead.findOne = jest.fn().mockResolvedValue(makeTrigger());
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', brokerPoll);
    });

    it('creates one run per message and lets the broker drop them', async () => {
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(ingestService.ingest).toHaveBeenCalledTimes(3);
      expect(ingestService.ingest).toHaveBeenCalledWith({ triggerId: TRIGGER_ID, organizationId: ORG_A, flowId: FLOW_ID, vertexId: VERTEX_ID }, { id: 'm1', body: { id: 'm1' } }, RunTriggerENUM.POLLING);
      expect(queue).toEqual([]);
    });

    it('keeps only the message that got no run, and goes on with the others', async () => {
      ingestService.ingest.mockImplementation((_t, m) => (m.id === 'm2' ? Promise.reject(new Error('unsupported Unicode escape sequence')) : Promise.resolve('ENQUEUED')));
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(queue).toEqual(['m2']);
      expect(ingestService.countUnsettledDelivery).toHaveBeenCalledTimes(1);
    });

    it.each(['FLOW_DISABLED', 'FLOW_NOT_PUBLISHED', 'ORG_INACTIVE', 'OVER_BUDGET', 'SUBSCRIPTION_INACTIVE', 'BUDGET_CHECK_UNAVAILABLE'])('does not touch the queue while runs are blocked: %s', async (reason) => {
      enqueueService.messageTriggerBlockReason.mockResolvedValue(reason);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(enqueueService.messageTriggerBlockReason).toHaveBeenCalledWith(ORG_A, FLOW_ID, VERTEX_ID);
      expect(received).toBe(0);
      expect(connectorInternal.resolveCredentialsEnvelope).not.toHaveBeenCalled();
      expect(queue).toEqual(['m1', 'm2', 'm3']);
    });

    it('stops the batch when runs become blocked in the middle, without calling the messages stuck', async () => {
      enqueueService.messageTriggerBlockReason.mockResolvedValueOnce(null).mockResolvedValue('OVER_BUDGET');
      ingestService.ingest.mockResolvedValueOnce('ENQUEUED').mockRejectedValue(new Error('Credit balance exhausted'));
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(queue).toEqual(['m2', 'm3']);
      expect(ingestService.ingest).toHaveBeenCalledTimes(2);
      expect(ingestService.countUnsettledDelivery).not.toHaveBeenCalled();
    });

    it('stops the batch when the database is gone', async () => {
      jest.useFakeTimers();
      enqueueService.messageTriggerBlockReason.mockResolvedValueOnce(null).mockRejectedValue(new Error('db down'));
      ingestService.ingest.mockRejectedValue(new Error('db down'));
      await pollThrough();
      expect(queue).toEqual(['m1', 'm2', 'm3']);
      expect(ingestService.ingest).toHaveBeenCalledTimes(1);
    });

    it('lets the broker drop a redelivered message whose run exists', async () => {
      ingestService.ingest.mockResolvedValue('DUPLICATE');
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(queue).toEqual([]);
    });

    it('reports a message that keeps failing from its third delivery on, once per poll', async () => {
      ingestService.ingest.mockRejectedValue(new Error('invalid byte sequence'));
      ingestService.countUnsettledDelivery.mockResolvedValue(2);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(events.sendMessage).not.toHaveBeenCalled();

      ingestService.countUnsettledDelivery.mockResolvedValue(3);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(events.sendMessage).toHaveBeenCalledTimes(1);
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.message_stuck', {
        organizationId: ORG_A,
        flowId: FLOW_ID,
        triggerId: TRIGGER_ID,
        vendor: 'sqs',
        count: 3,
        sampleMessageId: 'm1',
        deliveries: 3,
        reason: 'No run could be created: invalid byte sequence',
      });
    });

    it('reports messages that cannot be removed although their runs exist', async () => {
      ingestService.ingest.mockResolvedValue('DUPLICATE');
      ingestService.countUnsettledDelivery.mockResolvedValue(3);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      const [, payload] = events.sendMessage.mock.calls[0] as [string, { reason: string }];
      expect(payload.reason).toContain('could not be removed from the queue');
    });

    /** Runs a poll with fake time, well past every wait in it. */
    const pollThrough = async (): Promise<void> => {
      const poll = scheduler.executePoll(TRIGGER_ID, ORG_A);
      await jest.advanceTimersByTimeAsync(80_000);
      await poll;
    };
    afterEach(() => jest.useRealTimers());

    // The message is leased anyway. Giving it back would cost one of its delivery
    // attempts, and a few short outages would send it to the dead-letter queue.
    it.each(['BUDGET_CHECK_UNAVAILABLE', 'DATABASE_UNAVAILABLE'])('holds the message through a short outage and then creates its run: %s', async (outage) => {
      jest.useFakeTimers();
      ingestService.ingest.mockRejectedValueOnce(new Error('no answer'));
      enqueueService.messageTriggerBlockReason.mockResolvedValueOnce(null);
      for (let i = 0; i < 4; i++) {
        if (outage === 'DATABASE_UNAVAILABLE') enqueueService.messageTriggerBlockReason.mockRejectedValueOnce(new Error('db down'));
        else enqueueService.messageTriggerBlockReason.mockResolvedValueOnce(outage);
      }
      await pollThrough();
      expect(queue).toEqual([]);
      expect(ingestService.ingest.mock.calls.map((c) => c[1].id)).toEqual(['m1', 'm1', 'm2', 'm3']);
      expect(gate.pause).not.toHaveBeenCalled();
      expect(ingestService.countUnsettledDelivery).not.toHaveBeenCalled();
    });

    it('does not hold a message for a state that somebody has to change', async () => {
      ingestService.ingest.mockRejectedValue(new Error('exhausted'));
      enqueueService.messageTriggerBlockReason.mockResolvedValueOnce(null).mockResolvedValue('OVER_BUDGET');
      await scheduler.executePoll(TRIGGER_ID, ORG_A); // real time: a wait would time the test out
      expect(gate.pause).toHaveBeenCalledTimes(1);
      expect(ingestService.ingest).toHaveBeenCalledTimes(1);
    });

    describe('when runs become blocked in the middle of a batch', () => {
      const rejections: unknown[] = [];
      beforeEach(() => {
        rejections.length = 0;
        scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', async (_c, _cr, { onMessage }) => {
          for (const id of queue) await onMessage({ id, body: {} }).catch((e: unknown) => rejections.push(e));
          return { messages: [] };
        });
        ingestService.ingest.mockResolvedValueOnce('ENQUEUED').mockRejectedValue(new Error('no answer'));
        enqueueService.messageTriggerBlockReason.mockResolvedValueOnce(null).mockResolvedValue('BUDGET_CHECK_UNAVAILABLE');
      });

      it('tells the poll function to give the rest back, and pauses the trigger', async () => {
        jest.useFakeTimers();
        await pollThrough();
        expect(rejections).toHaveLength(2);
        for (const e of rejections) expect(e).toMatchObject({ stopBatch: true });
        expect(gate.pause).toHaveBeenCalledTimes(1);
        expect(gate.pause).toHaveBeenCalledWith(TRIGGER_ID);
      });
    });

    it('does not ask to give back a message that fails on its own, and does not pause', async () => {
      const rejected: unknown[] = [];
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', async (_c, _cr, { onMessage }) => {
        await onMessage({ id: 'm1', body: {} }).catch((e: unknown) => rejected.push(e));
        return { messages: [] };
      });
      ingestService.ingest.mockRejectedValue(new Error('invalid byte sequence'));
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect((rejected[0] as { stopBatch?: boolean }).stopBatch).toBeUndefined();
      expect(gate.pause).not.toHaveBeenCalled();
    });

    it('does not poll a paused trigger', async () => {
      gate.allowance.mockResolvedValue({ paused: true, oneAtATime: true });
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(received).toBe(0);
      expect(enqueueService.messageTriggerBlockReason).not.toHaveBeenCalled();
    });

    it('tells the poll function to take one message at a time after trouble', async () => {
      const seen: Array<boolean | undefined> = [];
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', (_c, _cr, o) => {
        seen.push(o.oneAtATime);
        return Promise.resolve({ messages: [] });
      });
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      gate.allowance.mockResolvedValue({ paused: false, oneAtATime: true });
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(seen).toEqual([false, true]);
    });

    it.each([
      ['the queue gives up after 2: at the 2nd', 2, 2, 2, true],
      ['the queue gives up after 2: not at the 1st', 2, 1, 1, false],
      ['the queue gives up after 1: at the 1st', 1, 1, 1, true],
      ['earlier deliveries failed for another reason: at the last one', 5, 5, 1, true],
      ['the queue gives up after 10: at the 3rd', 10, 3, 3, true],
      ['no dead-letter queue: not at the 2nd', Infinity, 2, 2, false],
      ['the limit cannot be read: at the 2nd', undefined, 2, 2, true],
    ])('reports a failing message before it is gone. %s', async (_name, limit, deliveries, counted, reported) => {
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', async (_c, _cr, { onMessage }) => {
        await onMessage({ id: 'm1', body: {}, deliveries, deliveryLimit: () => Promise.resolve(limit) }).catch(() => undefined);
        return { messages: [] };
      });
      ingestService.ingest.mockRejectedValue(new Error('invalid byte sequence'));
      ingestService.countUnsettledDelivery.mockResolvedValue(counted);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(events.sendMessage).toHaveBeenCalledTimes(reported ? 1 : 0);
      if (reported) expect(events.sendMessage).toHaveBeenCalledWith('trigger.message_stuck', expect.objectContaining({ deliveries }));
    });

    it.each([
      ['at its 3rd delivery', 3, 1],
      ['not yet at its 1st', 1, 0],
    ])('reports a message that the runner refused as too large, %s', async (_name, counted, reports) => {
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', async (_c, _cr, { onNotHandedOver }) => {
        await onNotHandedOver({ id: 'm1', body: undefined, deliveries: counted }, 'The message is too large.');
        return { messages: [] };
      });
      ingestService.countUnsettledDelivery.mockResolvedValue(counted);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(ingestService.ingest).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledTimes(reports);
      if (reports) expect(events.sendMessage).toHaveBeenCalledWith('trigger.message_stuck', expect.objectContaining({ reason: 'The message is too large.', sampleMessageId: 'm1' }));
    });

    it('counts nothing against a message that comes back because this server stops', async () => {
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', async (_c, _cr, { onNotHandedOver }) => {
        scheduler.onModuleDestroy();
        await onNotHandedOver({ id: 'm1', body: undefined, deliveries: 3 }, 'The poll ended before its turn.');
        return { messages: [] };
      });
      ingestService.countUnsettledDelivery.mockResolvedValue(3);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(ingestService.countUnsettledDelivery).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('tells the poll function whose messages they are, and how long it may ask for more', async () => {
      const poll = jest.fn<Promise<PollResult>, Parameters<PollFunction>>().mockResolvedValue({ messages: [] });
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', poll);
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(poll.mock.calls[0][0].config['organizationId']).toBe(ORG_A);
      // Half of the deadline is left for the messages that it has by then.
      expect(poll.mock.calls[0][2].receiveForMs).toBe(30_000);
    });

    it('gives up a poll function that ignores its deadline, and takes nothing more from it', async () => {
      jest.useFakeTimers();
      try {
        let late!: PollOptions['onMessage'];
        scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', (_c, _cr, { onMessage }) => {
          late = onMessage;
          return new Promise(() => undefined);
        });
        const poll = scheduler.executePoll(TRIGGER_ID, ORG_A);
        await jest.advanceTimersByTimeAsync(120_000);
        await poll;
        await expect(late({ id: 'm1', body: {} })).rejects.toMatchObject({ stopBatch: true });
        expect(ingestService.ingest).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('still ingests what an older runner returns after acknowledging by itself', async () => {
      scheduler.registerPollFunction('sqs', 'SqsReceiveMessages', () => Promise.resolve({ messages: [{ id: 'old-1', body: {} }] }));
      await scheduler.executePoll(TRIGGER_ID, ORG_A);
      expect(ingestService.ingest).toHaveBeenCalledTimes(1);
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
