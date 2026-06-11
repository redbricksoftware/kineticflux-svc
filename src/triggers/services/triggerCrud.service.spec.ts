import { NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { CreateSecretRefDTO, DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, SecretKindENUM, SignatureStrategyENUM, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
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

// Repository mock typed so `mock.calls[i][j]` reads `unknown` (narrowable), not `any`.
type RepoMock<T extends object> = {
  findOne: jest.Mock<Promise<T | null>, unknown[]>;
  find: jest.Mock<Promise<T[]>, unknown[]>;
  save: jest.Mock<Promise<T>, unknown[]>;
};
type EmMock = { save: jest.Mock<Promise<Trigger>, unknown[]> };
type SecretRefsMock = {
  create: jest.Mock<Promise<{ secretRefId: string }>, unknown[]>;
  softDelete: jest.Mock<Promise<{ hardDeleted: boolean }>, unknown[]>;
};
type EventsMock = { sendMessage: jest.Mock<Promise<void>, unknown[]> };
type DataSourceMock = { transaction: jest.Mock };

/** Reads the `kind` field off a captured `secretRefs.create(orgId, dto, ...)` call. */
function createdSecretKind(call: unknown[] | undefined): SecretKindENUM {
  const dto = call?.[1] as CreateSecretRefDTO | undefined;
  return dto?.kind as SecretKindENUM;
}

describe('TriggerCrudService', () => {
  let service: TriggerCrudService;
  let triggers: RepoMock<Trigger>;
  let triggersRead: RepoMock<Trigger>;
  let flowsRead: RepoMock<Flow>;
  let secretRefsService: SecretRefsMock;
  let events: EventsMock;
  let dataSource: DataSourceMock;
  let em: EmMock;

  const existingRow = makeRow();

  beforeEach(() => {
    em = {
      save: jest.fn<Promise<Trigger>, unknown[]>((_cls: unknown, data: unknown) => Promise.resolve({ ...makeRow(), ...(data as Partial<Trigger>) })),
    };

    triggers = {
      findOne: jest.fn<Promise<Trigger | null>, unknown[]>().mockResolvedValue(existingRow),
      find: jest.fn<Promise<Trigger[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Trigger>, unknown[]>((row: unknown) => Promise.resolve(row as Trigger)),
    };

    triggersRead = {
      findOne: jest.fn<Promise<Trigger | null>, unknown[]>().mockResolvedValue(null),
      find: jest.fn<Promise<Trigger[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Trigger>, unknown[]>(),
    };

    flowsRead = {
      findOne: jest.fn<Promise<Flow | null>, unknown[]>().mockResolvedValue({ flowId: FLOW_ID, organizationId: ORG_ID } as Flow),
      find: jest.fn<Promise<Flow[]>, unknown[]>().mockResolvedValue([]),
      save: jest.fn<Promise<Flow>, unknown[]>(),
    };

    secretRefsService = {
      create: jest.fn<Promise<{ secretRefId: string }>, unknown[]>().mockResolvedValue({ secretRefId: 'new-ref-1' }),
      softDelete: jest.fn<Promise<{ hardDeleted: boolean }>, unknown[]>().mockResolvedValue({ hardDeleted: false }),
    };

    events = { sendMessage: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined) };

    dataSource = {
      transaction: jest.fn((cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)),
    };

    service = new TriggerCrudService(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowsRead as unknown as Repository<Flow>,
      secretRefsService as unknown as SecretRefService,
      events as unknown as KFEventEmitterV2,
      dataSource as unknown as DataSource,
    );
  });

  describe('createForVertex', () => {
    it('mints both signing AND polling secrets when signatureStrategy is API_KEY', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });

      const result = await service.createForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      expect(result.signingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.pollingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.signingSecret).not.toBe(result.pollingSecret);
      expect(result.row.signingSecretRefId).toBe('signing-ref-1');
      expect(result.row.pollingSecretRefId).toBe('polling-ref-1');

      const calls = secretRefsService.create.mock.calls;
      expect(createdSecretKind(calls[0])).toBe(SecretKindENUM.WEBHOOK_SECRET);
      expect(createdSecretKind(calls[1])).toBe(SecretKindENUM.POLLING_SECRET);
    });

    it('mints NEITHER secret when signatureStrategy is NONE', async () => {
      const config = { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, signatureStrategy: SignatureStrategyENUM.NONE };
      const result = await service.createForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);
      expect(result.signingSecret).toBeNull();
      expect(result.pollingSecret).toBeNull();
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });

    it('emits trigger.created with actorUserId in payload', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });

      await service.createForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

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
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' });

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      expect(createdSecretKind(secretRefsService.create.mock.calls[0])).toBe(SecretKindENUM.WEBHOOK_SECRET);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'sig-old', ACTOR_ID);
      expect(result.signingSecret).toBeTruthy();
      expect(result.pollingSecret).toBeNull();
    });

    it('rotates only the polling secret when rotatePollingSecret=true and rotateSecret omitted', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'poll-new' });

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      expect(createdSecretKind(secretRefsService.create.mock.calls[0])).toBe(SecretKindENUM.POLLING_SECRET);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'poll-old', ACTOR_ID);
      expect(result.signingSecret).toBeNull();
      expect(result.pollingSecret).toBeTruthy();
    });

    it('rotates both when both flags are true', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' }).mockResolvedValueOnce({ secretRefId: 'poll-new' });

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true, rotatePollingSecret: true }, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(2);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'sig-old', ACTOR_ID);
      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'poll-old', ACTOR_ID);
      expect(result.signingSecret).toBeTruthy();
      expect(result.pollingSecret).toBeTruthy();
    });

    it('rotates the polling secret on a row whose pollingSecretRefId is null (existing pre-feature trigger)', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: null }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'poll-new' });

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID);

      expect(secretRefsService.softDelete).not.toHaveBeenCalled();
      expect(result.pollingSecret).toBeTruthy();
    });

    it('persists the trigger row BEFORE soft-deleting the old SecretRef (bug #2 regression) — via transaction em.save', async () => {
      // svc-35-F1: rotation now runs inside a dataSource.transaction so the new
      // SecretRef DB row inserts + trigger save are atomic. The em.save() happens
      // INSIDE the transaction callback, and softDeletes happen AFTER the
      // transaction commits. We pin the order via invocationCallOrder:
      // em.save < softDelete.
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: 'poll-old' }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' }).mockResolvedValueOnce({ secretRefId: 'poll-new' });

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true, rotatePollingSecret: true }, ACTOR_ID);

      // em.save is called inside the transaction (not triggers.save directly).
      const emSaveOrder = em.save.mock.invocationCallOrder[0];
      const softDeleteOrders = secretRefsService.softDelete.mock.invocationCallOrder;
      expect(emSaveOrder).toBeDefined();
      expect(softDeleteOrders.length).toBe(2);
      for (const order of softDeleteOrders) {
        expect(order).toBeGreaterThan(emSaveOrder);
      }
      // triggers.save is NOT called directly; em.save is used instead.
      expect(triggers.save).not.toHaveBeenCalled();
    });

    it('rotation: new SecretRef creates and trigger save run inside the same transaction (svc-35-F1)', async () => {
      // Verifies that dataSource.transaction is called during a rotation so a DB
      // failure in triggers.save cannot leave a committed SecretRef row with no
      // owning trigger row (orphan).
      triggers.findOne.mockResolvedValue(makeRow({ signingSecretRefId: 'sig-old', pollingSecretRefId: null }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-new' });

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR_ID);

      // dataSource.transaction should have been called (rotation path).
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      // secretRefs.create is called inside the tx callback (with em as the last arg).
      const createCall = secretRefsService.create.mock.calls[0] as unknown[];
      // The last argument passed to secretRefs.create is the EntityManager from the tx.
      const emArg = createCall[createCall.length - 1];
      expect(emArg).toBe(em);
    });

    it('non-rotation scalar updates still use the transaction (trigger save is always inside it)', async () => {
      triggers.findOne.mockResolvedValue(makeRow());

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { name: 'renamed' }, ACTOR_ID);

      // Even non-rotation updates run the trigger save inside the dataSource.transaction
      // callback via em.save(), so triggers.save is never called directly.
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(triggers.save).not.toHaveBeenCalled();
      expect(em.save).toHaveBeenCalled();
    });

    it('throws cannot_rotate_none_strategy when rotating either flag on a NONE trigger', async () => {
      triggers.findOne.mockResolvedValue(
        makeRow({
          config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, signatureStrategy: SignatureStrategyENUM.NONE } as unknown as Record<string, unknown>,
          signingSecretRefId: null,
          pollingSecretRefId: null,
        }),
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
      triggers.findOne.mockResolvedValue(null);

      await expect(service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID)).rejects.toThrow(NotFoundException);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });
});
