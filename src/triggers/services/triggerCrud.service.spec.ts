import { BadRequestException, NotFoundException, ConflictException } from '@nestjs/common';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, SecretKindENUM, SignatureStrategyENUM, Trigger, TriggerKindENUM, TriggerWithSecretDTO } from '@kineticflux/shared-dto';
import { TriggerCrudService } from './triggerCrud.service.js';

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const TRIGGER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ACTOR_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function makeRow(overrides: Partial<Trigger> = {}): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    vertexId: 'v1',
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, signatureStrategy: SignatureStrategyENUM.API_KEY } as unknown as Record<string, unknown>,
    signingSecretRefId: 'sig-ref-1',
    pollingSecretRefId: null,
    ...overrides,
  } as unknown as Trigger;
}

describe('TriggerCrudService', () => {
  let service: TriggerCrudService;
  let triggers: jest.Mocked<Repository<Trigger>>;
  let triggersRead: jest.Mocked<Repository<Trigger>>;
  let flowsRead: jest.Mocked<Repository<Flow>>;
  let secretRefsService: { create: jest.Mock; softDelete: jest.Mock };
  let events: { sendMessage: jest.Mock };
  let dataSource: jest.Mocked<DataSource>;
  let em: jest.Mocked<EntityManager>;

  const existingRow = makeRow();

  beforeEach(() => {
    em = {
      save: jest.fn().mockImplementation((_cls: any, data: any) => Promise.resolve({ ...makeRow(), ...data })),
    };

    triggers = {
      findOne: jest.fn().mockResolvedValue(existingRow),
      save: jest.fn().mockImplementation((row: Trigger) => Promise.resolve(row)),
    };

    triggersRead = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
    };

    flowsRead = {
      findOne: jest.fn().mockResolvedValue({ flowId: FLOW_ID, organizationId: ORG_ID }),
    };

    secretRefsService = {
      create: jest.fn().mockResolvedValue({ secretRefId: 'new-ref-1' }),
      softDelete: jest.fn().mockResolvedValue({ hardDeleted: false }),
    };

    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    dataSource = {
      transaction: jest.fn().mockImplementation((cb: (em: EntityManager) => Promise<any>) => cb(em)),
    };

    service = new TriggerCrudService(triggers as any, triggersRead as any, flowsRead as any, secretRefsService as any, events as any, dataSource as any);
  });

  describe('createForVertex', () => {
    it('mints both signing AND polling secrets when signatureStrategy is API_KEY', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' } as any).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' } as any);

      const result = await service.createForVertex(em as any, ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      expect(result.signingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.pollingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.signingSecret).not.toBe(result.pollingSecret);
      expect(result.row.signingSecretRefId).toBe('signing-ref-1');
      expect(result.row.pollingSecretRefId).toBe('polling-ref-1');

      const calls = secretRefsService.create.mock.calls;
      expect(calls[0][1].kind).toBe(SecretKindENUM.WEBHOOK_SECRET);
      expect(calls[1][1].kind).toBe(SecretKindENUM.POLLING_SECRET);
    });

    it('mints NEITHER secret when signatureStrategy is NONE', async () => {
      const config = { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, signatureStrategy: SignatureStrategyENUM.NONE };
      const result = await service.createForVertex(em as any, ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);
      expect(result.signingSecret).toBeNull();
      expect(result.pollingSecret).toBeNull();
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });

    it('emits trigger.created with actorUserId in payload', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' } as any).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' } as any);

      await service.createForVertex(em as any, ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      expect(events.sendMessage).toHaveBeenCalledWith(
        'trigger.created',
        expect.objectContaining({
          actorUserId: ACTOR_ID,
          organizationId: ORG_ID,
        }),
      );
    });
  });

  describe('update', () => {
    it('rotates only the signing secret when rotateSecret=true and rotatePollingSecret omitted', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }) as any);
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' } as any);

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      expect(secretRefsService.create.mock.calls[0][1].kind).toBe(SecretKindENUM.WEBHOOK_SECRET);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'sig-old', ACTOR_ID);
      expect(result.signingSecret).toBeTruthy();
      expect(result.pollingSecret).toBeNull();
    });

    it('rotates only the polling secret when rotatePollingSecret=true and rotateSecret omitted', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }) as any);
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'poll-new' } as any);

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      expect(secretRefsService.create.mock.calls[0][1].kind).toBe(SecretKindENUM.POLLING_SECRET);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'poll-old', ACTOR_ID);
      expect(result.signingSecret).toBeNull();
      expect(result.pollingSecret).toBeTruthy();
    });

    it('rotates both when both flags are true', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }) as any);
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' } as any).mockResolvedValueOnce({ secretRefId: 'poll-new' } as any);

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true, rotatePollingSecret: true }, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(2);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'sig-old', ACTOR_ID);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'poll-old', ACTOR_ID);
      expect(result.signingSecret).toBeTruthy();
      expect(result.pollingSecret).toBeTruthy();
    });

    it('rotates the polling secret on a row whose pollingSecretRefId is null (existing pre-feature trigger)', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: null }) as any);
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'poll-new' } as any);

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID);

      expect(secretRefsService.softDelete).not.toHaveBeenCalled();
      expect(result.pollingSecret).toBeTruthy();
    });

    it('persists the trigger row BEFORE soft-deleting the old SecretRef (bug #2 regression)', async () => {
      // Pre-fix order was: create new ref → softDelete OLD ref → save row.
      // softDelete hard-DELETEs when bindingCount === 0, which tripped FK
      // RESTRICT because triggers.signingSecretRefId still pointed at OLD.
      // Post-fix: save row → softDelete. This test pins the order via
      // mock.invocationCallOrder.
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }) as any);
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' } as any).mockResolvedValueOnce({ secretRefId: 'poll-new' } as any);

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true, rotatePollingSecret: true }, ACTOR_ID);

      const saveOrder = triggers.save.mock.invocationCallOrder[0];
      const softDeleteOrders = secretRefsService.softDelete.mock.invocationCallOrder;
      expect(saveOrder).toBeDefined();
      expect(softDeleteOrders.length).toBe(2);
      for (const order of softDeleteOrders) {
        expect(order).toBeGreaterThan(saveOrder);
      }
    });

    it('throws cannot_rotate_none_strategy when rotating either flag on a NONE trigger', async () => {
      triggers.findOne.mockResolvedValue(
        makeRow({
          config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, signatureStrategy: SignatureStrategyENUM.NONE } as unknown as Record<string, unknown>,
          signingSecretRefId: null,
          pollingSecretRefId: null,
        }) as any,
      );

      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_rotate_none_strategy' } });
      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_rotate_none_strategy' } });
    });

    it('emits trigger.updated with actorUserId in payload', async () => {
      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { name: 'renamed' }, ACTOR_ID);

      expect(events.sendMessage).toHaveBeenCalledWith(
        'trigger.updated',
        expect.objectContaining({
          actorUserId: ACTOR_ID,
          organizationId: ORG_ID,
          triggerId: TRIGGER_ID,
        }),
      );
    });
  });

  describe('softDelete', () => {
    it('emits trigger.deleted with actorUserId in payload', async () => {
      await service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID);

      expect(events.sendMessage).toHaveBeenCalledWith(
        'trigger.deleted',
        expect.objectContaining({
          actorUserId: ACTOR_ID,
          organizationId: ORG_ID,
          triggerId: TRIGGER_ID,
        }),
      );
    });

    it('throws NotFoundException when trigger is not found', async () => {
      triggers.findOne.mockResolvedValue(null as any);

      await expect(service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID)).rejects.toThrow(NotFoundException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });
});
