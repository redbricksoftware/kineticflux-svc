import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, FlowRun, RunStatusENUM, SignatureStrategyENUM, Trigger, TriggerDisabledReasonENUM, TriggerKindENUM } from '@kineticflux/shared-dto';
import type { RunsCancelService } from '../../runs/services/runsCancel.service.js';
import { FlowDeletedTriggerConsumer, type FlowDeletedPayload } from './flow-deleted.consumer.js';
import type { TriggerCrudService } from '../services/triggerCrud.service.js';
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

interface TriggerRepoMock {
  createQueryBuilder: jest.Mock;
  find: jest.Mock;
}
interface TriggerReadRepoMock {
  find: jest.Mock;
}

describe('FlowDeletedTriggerConsumer', () => {
  let consumer: FlowDeletedTriggerConsumer;
  let triggers: TriggerRepoMock;
  let triggersRead: TriggerReadRepoMock;
  let runs: { find: jest.Mock };
  let runsCancel: { cancel: jest.Mock };
  let crud: { resume: jest.Mock };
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
      find: jest.fn().mockResolvedValue([]),
    };
    triggersRead = {
      find: jest.fn().mockResolvedValue([]),
    };
    runs = { find: jest.fn().mockResolvedValue([]) };
    crud = { resume: jest.fn().mockResolvedValue(undefined) };
    runsCancel = { cancel: jest.fn().mockResolvedValue({}) };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    consumer = new FlowDeletedTriggerConsumer(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      runs as unknown as Repository<FlowRun>,
      runsCancel as unknown as RunsCancelService,
      crud as unknown as TriggerCrudService,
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
    expect(qb.set).toHaveBeenCalledWith({ enabled: false, disabledReason: TriggerDisabledReasonENUM.FLOW_DELETED });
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

  // ── Restore (svc-081-01) ────────────────────────────────────────────────

  it('switches on again what the deletion of the flow switched off, and only that', async () => {
    const [a, b] = [makeTrigger({ triggerId: 't1', vertexId: 'v1' }), makeTrigger({ triggerId: 't2', vertexId: 'v2' })];
    triggers.find.mockResolvedValueOnce([a, b]);
    crud.resume.mockRejectedValueOnce(new Error('db blip'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await consumer.onFlowRestored({ flowId: FLOW_ID, organizationId: ORG_ID, restoredByUserId: ACTOR_ID });
    expect(triggers.find).toHaveBeenCalledWith({ where: { flowId: FLOW_ID, organizationId: ORG_ID, enabled: false, disabledReason: TriggerDisabledReasonENUM.FLOW_DELETED } });
    expect(crud.resume.mock.calls).toEqual([
      [a, ACTOR_ID],
      [b, ACTOR_ID],
    ]);
  });

  // ── Runs that still wait (svc-114-01) ───────────────────────────────────
  // Taking only the job away left the row QUEUED, and the QUEUED sweep of
  // RunsReconcilerService put the job back: the deleted flow ran after all.

  it('cancels every run that still waits, also one for an agent, as a person would', async () => {
    runs.find.mockResolvedValueOnce([{ flowRunId: 'run-1' }, { flowRunId: 'run-2' }]);
    await consumer.onFlowDeleted(payload);
    expect(runs.find).toHaveBeenCalledWith(expect.objectContaining({ where: { flowId: FLOW_ID, organizationId: ORG_ID, status: RunStatusENUM.QUEUED } }));
    expect(runsCancel.cancel.mock.calls).toEqual([
      [ORG_ID, 'run-1'],
      [ORG_ID, 'run-2'],
    ]);
  });

  it('goes on with the other runs when one cannot be cancelled, and says which', async () => {
    runs.find.mockResolvedValueOnce([{ flowRunId: 'run-1' }, { flowRunId: 'run-2' }]);
    runsCancel.cancel.mockRejectedValueOnce(new Error('no answer'));
    await expect(consumer.onFlowDeleted(payload)).resolves.toBeUndefined();
    expect(runsCancel.cancel).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ flow_run_id: 'run-1', error: 'no answer' }));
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
      runs as unknown as Repository<FlowRun>,
      runsCancel as unknown as RunsCancelService,
      crud as unknown as TriggerCrudService,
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
      runs as unknown as Repository<FlowRun>,
      runsCancel as unknown as RunsCancelService,
      crud as unknown as TriggerCrudService,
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
      runs as unknown as Repository<FlowRun>,
      runsCancel as unknown as RunsCancelService,
      crud as unknown as TriggerCrudService,
      events as unknown as KFEventEmitterV2,
      pollScheduler as unknown as import('../services/triggerPollScheduler.service.js').TriggerPollScheduler,
    );

    // Must not throw even though unscheduleTrigger throws.
    await expect(consumerWithScheduler.onFlowDeleted(payload)).resolves.toBeUndefined();
    // event was still emitted.
    expect(events.sendMessage).toHaveBeenCalledWith('trigger.disabled', expect.objectContaining({ triggerId: 't-poll' }));
  });
});
