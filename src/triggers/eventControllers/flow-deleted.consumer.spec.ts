import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, SignatureStrategyENUM, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import { FlowDeletedTriggerConsumer, type FlowDeletedPayload } from './flow-deleted.consumer';

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ACTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function makeTrigger(overrides: Partial<Trigger> & { triggerId: string; vertexId: string; vendor?: string; kind?: TriggerKindENUM }): Trigger {
  return {
    triggerId: overrides.triggerId,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    vertexId: overrides.vertexId,
    kind: overrides.kind ?? TriggerKindENUM.WEBHOOK,
    name: overrides.name ?? null,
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

describe('FlowDeletedTriggerConsumer', () => {
  let consumer: FlowDeletedTriggerConsumer;
  let triggers: jest.Mocked<Repository<Trigger>>;
  let triggersRead: jest.Mocked<Repository<Trigger>>;
  let events: { sendMessage: jest.Mock };
  let qb: { update: jest.Mock; set: jest.Mock; where: jest.Mock; execute: jest.Mock };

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
    } as unknown as jest.Mocked<Repository<Trigger>>;
    triggersRead = {
      find: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<Repository<Trigger>>;
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    consumer = new FlowDeletedTriggerConsumer(triggers, triggersRead, events as never);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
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
    expect(qb.where).toHaveBeenCalledWith(
      expect.stringContaining('flowId = :flowId'),
      { flowId: FLOW_ID, orgId: ORG_ID },
    );
    expect(qb.execute).toHaveBeenCalledTimes(1);

    expect(events.sendMessage).toHaveBeenCalledTimes(3);
    expect(events.sendMessage).toHaveBeenNthCalledWith(1, 'trigger.disabled', expect.objectContaining({
      triggerId: 't1',
      vendor: 'slack',
      reason: 'flow_deleted',
      ingressPath: `/webhooks/${FLOW_ID}/t1`,
      kind: TriggerKindENUM.WEBHOOK,
    }));
    expect(events.sendMessage).toHaveBeenNthCalledWith(2, 'trigger.disabled', expect.objectContaining({
      triggerId: 't2',
      vendor: 'stripe',
      ingressPath: `/webhooks/${FLOW_ID}/t2`,
    }));
    expect(events.sendMessage).toHaveBeenNthCalledWith(3, 'trigger.disabled', expect.objectContaining({
      triggerId: 't3',
      vendor: 'generic',
      ingressPath: `/webhooks/${FLOW_ID}/t3`,
    }));
  });

  it('continues with the rest when one trigger.disabled emit fails', async () => {
    const rows = [
      makeTrigger({ triggerId: 't1', vertexId: 'v1', vendor: 'slack' }),
      makeTrigger({ triggerId: 't2', vertexId: 'v2', vendor: 'stripe' }),
    ];
    triggersRead.find.mockResolvedValueOnce(rows);
    events.sendMessage
      .mockRejectedValueOnce(new Error('emit boom'))
      .mockResolvedValueOnce(undefined);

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

    expect(events.sendMessage).toHaveBeenCalledWith('trigger.disabled', expect.objectContaining({
      triggerId: 't-sched',
      kind: TriggerKindENUM.SCHEDULE,
      vendor: 'n/a',
      ingressPath: null,
    }));
  });
});
