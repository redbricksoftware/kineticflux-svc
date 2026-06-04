import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, FlowRun, RunStatusENUM, SignatureStrategyENUM, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import type { Queue } from 'bullmq';
import { FlowDeletedTriggerConsumer, type FlowDeletedPayload } from './flow-deleted.consumer.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ACTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function makeTrigger(overrides: Partial<Trigger> & { triggerId: string; vertexId: string; vendor?: string; kind?: TriggerKindENUM }): Trigger {
  return {
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      vendor: overrides.vendor ?? 'generic',
    } as unknown as Record<string, unknown>,
    signingSecretRefId: 'sig-1',
    pollingSecretRefId: null,
    ...overrides,
  } as unknown as Trigger;
}

interface QueueMock {
  name: string;
  remove: jest.Mock;
}

function makeQueueMock(): QueueMock {
  return {
    name: 'runs-default',
    remove: jest.fn().mockResolvedValue(1),
  };
}

interface TriggerRepoMock {
  createQueryBuilder: jest.Mock;
}
interface TriggerReadRepoMock {
  find: jest.Mock;
}
interface FlowRunReadRepoMock {
  find: jest.Mock;
}

describe('FlowDeletedTriggerConsumer', () => {
  let consumer: FlowDeletedTriggerConsumer;
  let triggers: TriggerRepoMock;
  let triggersRead: TriggerReadRepoMock;
  let flowRunsRead: FlowRunReadRepoMock;
  let defaultQueue: QueueMock;
  let highQueue: QueueMock;
  let lowQueue: QueueMock;
  let events: { sendMessage: jest.Mock };
  let qb: { update: jest.Mock; set: jest.Mock; where: jest.Mock; execute: jest.Mock };
  let warnSpy: jest.SpyInstance;

  const payload: FlowDeletedPayload = {
    flowId: FLOW_ID,
    organizationId: ORG_ID,
    deletedByUserId: ACTOR_ID,
    deletedAt: new Date('2026-05-21T12:00:00Z'),
  };

  beforeEach(() => {
    qb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 0 }),
    };
    triggers = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    triggersRead = {
      find: jest.fn().mockResolvedValue([]),
    };
    flowRunsRead = {
      find: jest.fn().mockResolvedValue([]),
    };
    defaultQueue = makeQueueMock();
    defaultQueue.name = 'runs-default';
    highQueue = makeQueueMock();
    highQueue.name = 'runs-high';
    lowQueue = makeQueueMock();
    lowQueue.name = 'runs-low';
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    consumer = new FlowDeletedTriggerConsumer(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowRunsRead as unknown as Repository<FlowRun>,
      defaultQueue as unknown as Queue,
      highQueue as unknown as Queue,
      lowQueue as unknown as Queue,
      events as unknown as KFEventEmitterV2,
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('is a no-op when payload is missing flowId or organizationId', async () => {
    await consumer.onFlowDeleted({ flowId: '', organizationId: ORG_ID, deletedByUserId: ACTOR_ID, deletedAt: new Date() });
    expect(triggersRead.find).not.toHaveBeenCalled();
    expect(triggers.createQueryBuilder).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('is a no-op when the flow has no enabled triggers', async () => {
    triggersRead.find.mockResolvedValueOnce([]);
    await consumer.onFlowDeleted(payload);
    expect(triggers.createQueryBuilder).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('disables all enabled triggers and emits trigger.disabled per row', async () => {
    const rows = [
      makeTrigger({ triggerId: 't1', vertexId: 'v-slack', vendor: 'slack', name: 'Slack channel events' }),
      makeTrigger({ triggerId: 't2', vertexId: 'v-stripe', vendor: 'stripe', name: 'Stripe charge.succeeded' }),
      makeTrigger({ triggerId: 't3', vertexId: 'v-generic', vendor: 'generic', name: null }),
    ];
    triggersRead.find.mockResolvedValueOnce(rows);

    await consumer.onFlowDeleted(payload);

    expect(triggersRead.find).toHaveBeenCalledWith({
      where: { flowId: FLOW_ID, organizationId: ORG_ID, enabled: true },
    });

    expect(triggers.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(qb.set).toHaveBeenCalledWith({ enabled: false });
    expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('flowId = :flowId'), { flowId: FLOW_ID, orgId: ORG_ID });
    expect(qb.execute).toHaveBeenCalledTimes(1);

    expect(events.sendMessage).toHaveBeenCalledTimes(3);
    expect(events.sendMessage).toHaveBeenNthCalledWith(
      1,
      'trigger.disabled',
      expect.objectContaining({
        triggerId: 't1',
        vendor: 'slack',
        reason: 'flow_deleted',
        ingressPath: `/webhooks/${FLOW_ID}/t1`,
        kind: TriggerKindENUM.WEBHOOK,
      }),
    );
    expect(events.sendMessage).toHaveBeenNthCalledWith(
      2,
      'trigger.disabled',
      expect.objectContaining({
        triggerId: 't2',
        vendor: 'stripe',
        ingressPath: `/webhooks/${FLOW_ID}/t2`,
      }),
    );
    expect(events.sendMessage).toHaveBeenNthCalledWith(
      3,
      'trigger.disabled',
      expect.objectContaining({
        triggerId: 't3',
        vendor: 'generic',
        ingressPath: `/webhooks/${FLOW_ID}/t3`,
      }),
    );
  });

  it('continues with the rest when one trigger.disabled emit fails', async () => {
    const rows = [makeTrigger({ triggerId: 't1', vertexId: 'v1', vendor: 'slack' }), makeTrigger({ triggerId: 't2', vertexId: 'v2', vendor: 'stripe' })];
    triggersRead.find.mockResolvedValueOnce(rows);
    events.sendMessage.mockRejectedValueOnce(new Error('emit boom')).mockResolvedValueOnce(undefined);

    await expect(consumer.onFlowDeleted(payload)).resolves.toBeUndefined();
    expect(events.sendMessage).toHaveBeenCalledTimes(2);
    expect(qb.execute).toHaveBeenCalledTimes(1);
  });

  it('falls back to generic vendor + null ingressPath for non-WEBHOOK triggers', async () => {
    const scheduleTrigger = makeTrigger({
      triggerId: 't-sched',
      vertexId: 'v-sched',
      kind: TriggerKindENUM.SCHEDULE,
    });
    triggersRead.find.mockResolvedValueOnce([scheduleTrigger]);

    await consumer.onFlowDeleted(payload);

    expect(events.sendMessage).toHaveBeenCalledWith(
      'trigger.disabled',
      expect.objectContaining({
        triggerId: 't-sched',
        kind: TriggerKindENUM.SCHEDULE,
        vendor: 'n/a',
        ingressPath: null,
      }),
    );
  });

  // ── Queue-drain tests (Tier-2 §11.a) ────────────────────────────────────

  it('removes queued run-execution jobs matching flowId', async () => {
    const OTHER_FLOW_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    // flowRunsRead returns 2 rows for the deleted flow + 1 for a different flow.
    // The different-flow row should never reach queue.remove because the DB
    // query is org+flow scoped — it won't be returned at all. We model this by
    // having flowRunsRead return only the 2 matching rows.
    flowRunsRead.find.mockResolvedValueOnce([{ flowRunId: 'run-1' } as FlowRun, { flowRunId: 'run-2' } as FlowRun]);
    // Other flow's job (run-3) is intentionally NOT returned by the repo mock.
    void OTHER_FLOW_ID;

    await consumer.onFlowDeleted(payload);

    // Each flowRunId is attempted across all 3 queues (remove is a no-op if not present).
    for (const queue of [defaultQueue, highQueue, lowQueue]) {
      expect(queue.remove).toHaveBeenCalledWith('run-1');
      expect(queue.remove).toHaveBeenCalledWith('run-2');
      expect(queue.remove).not.toHaveBeenCalledWith('run-3');
    }
  });

  it('leaves active jobs untouched', async () => {
    // Only QUEUED rows are returned by the read repo (active runs have status
    // RUNNING, not QUEUED, so they are excluded by the where clause). We
    // assert the DB query is scoped correctly and that only the queued run
    // reaches remove().
    flowRunsRead.find.mockImplementationOnce(({ where }) => {
      expect(where).toMatchObject({ flowId: FLOW_ID, organizationId: ORG_ID, status: RunStatusENUM.QUEUED });
      return Promise.resolve([{ flowRunId: 'run-queued' } as FlowRun]);
    });

    await consumer.onFlowDeleted(payload);

    for (const queue of [defaultQueue, highQueue, lowQueue]) {
      expect(queue.remove).toHaveBeenCalledWith('run-queued');
      // run-active is never passed to remove because it is RUNNING in the DB
      // and is therefore excluded from the read repo result.
      expect(queue.remove).not.toHaveBeenCalledWith('run-active');
    }
  });

  // ── W14: POLLING trigger unschedule on flow delete ──────────────────────

  it('calls pollScheduler.unscheduleTrigger for POLLING-kind triggers', async () => {
    const pollingTrigger = makeTrigger({
      triggerId: 't-poll',
      vertexId: 'v-poll',
      kind: TriggerKindENUM.POLLING,
    });
    triggersRead.find.mockResolvedValueOnce([pollingTrigger]);

    const pollScheduler = { unscheduleTrigger: jest.fn().mockResolvedValue(undefined) };
    const consumerWithScheduler = new FlowDeletedTriggerConsumer(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowRunsRead as unknown as Repository<FlowRun>,
      defaultQueue as unknown as Queue,
      highQueue as unknown as Queue,
      lowQueue as unknown as Queue,
      events as unknown as KFEventEmitterV2,
      pollScheduler as unknown as import('../services/triggerPollScheduler.service.js').TriggerPollScheduler,
    );

    await consumerWithScheduler.onFlowDeleted(payload);

    expect(pollScheduler.unscheduleTrigger).toHaveBeenCalledWith('t-poll');
  });

  it('does NOT call pollScheduler.unscheduleTrigger for WEBHOOK-kind triggers', async () => {
    const webhookTrigger = makeTrigger({ triggerId: 't-wh', vertexId: 'v-wh', kind: TriggerKindENUM.WEBHOOK });
    triggersRead.find.mockResolvedValueOnce([webhookTrigger]);

    const pollScheduler = { unscheduleTrigger: jest.fn().mockResolvedValue(undefined) };
    const consumerWithScheduler = new FlowDeletedTriggerConsumer(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowRunsRead as unknown as Repository<FlowRun>,
      defaultQueue as unknown as Queue,
      highQueue as unknown as Queue,
      lowQueue as unknown as Queue,
      events as unknown as KFEventEmitterV2,
      pollScheduler as unknown as import('../services/triggerPollScheduler.service.js').TriggerPollScheduler,
    );

    await consumerWithScheduler.onFlowDeleted(payload);

    expect(pollScheduler.unscheduleTrigger).not.toHaveBeenCalled();
  });

  it('does not throw if pollScheduler is null (no scheduler injected)', async () => {
    const pollingTrigger = makeTrigger({
      triggerId: 't-poll',
      vertexId: 'v-poll',
      kind: TriggerKindENUM.POLLING,
    });
    triggersRead.find.mockResolvedValueOnce([pollingTrigger]);

    // consumer is constructed WITHOUT pollScheduler (the default null case)
    await expect(consumer.onFlowDeleted(payload)).resolves.toBeUndefined();
  });

  it('continues processing when pollScheduler.unscheduleTrigger throws', async () => {
    const pollingTrigger = makeTrigger({
      triggerId: 't-poll',
      vertexId: 'v-poll',
      kind: TriggerKindENUM.POLLING,
    });
    triggersRead.find.mockResolvedValueOnce([pollingTrigger]);

    const pollScheduler = { unscheduleTrigger: jest.fn().mockRejectedValue(new Error('scheduler down')) };
    const consumerWithScheduler = new FlowDeletedTriggerConsumer(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowRunsRead as unknown as Repository<FlowRun>,
      defaultQueue as unknown as Queue,
      highQueue as unknown as Queue,
      lowQueue as unknown as Queue,
      events as unknown as KFEventEmitterV2,
      pollScheduler as unknown as import('../services/triggerPollScheduler.service.js').TriggerPollScheduler,
    );

    // Must not throw even though unscheduleTrigger throws.
    await expect(consumerWithScheduler.onFlowDeleted(payload)).resolves.toBeUndefined();
    // event was still emitted.
    expect(events.sendMessage).toHaveBeenCalledWith('trigger.disabled', expect.objectContaining({ triggerId: 't-poll' }));
  });

  it('continues draining when one remove() throws', async () => {
    flowRunsRead.find.mockResolvedValueOnce([{ flowRunId: 'run-1' } as FlowRun, { flowRunId: 'run-2' } as FlowRun, { flowRunId: 'run-3' } as FlowRun]);

    // Make defaultQueue.remove throw only for run-2 (job-2 in the spec).
    defaultQueue.remove
      .mockResolvedValueOnce(1) // run-1 on default — ok
      .mockRejectedValueOnce(new Error('redis blip')) // run-2 on default — throws
      .mockResolvedValueOnce(1); // run-3 on default — ok

    await expect(consumer.onFlowDeleted(payload)).resolves.toBeUndefined();

    // run-1 and run-3 were still attempted on all queues.
    expect(defaultQueue.remove).toHaveBeenCalledWith('run-1');
    expect(defaultQueue.remove).toHaveBeenCalledWith('run-3');
    for (const queue of [highQueue, lowQueue]) {
      expect(queue.remove).toHaveBeenCalledWith('run-1');
      expect(queue.remove).toHaveBeenCalledWith('run-2');
      expect(queue.remove).toHaveBeenCalledWith('run-3');
    }

    // A warn line is emitted for the failing remove.
    expect(warnSpy).toHaveBeenCalledWith('flow.deleted queue drain remove failed', expect.objectContaining({ flow_run_id: 'run-2', error: 'redis blip' }));
  });
});
