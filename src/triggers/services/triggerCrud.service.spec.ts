import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, QueryFailedError, Repository } from 'typeorm';
import { CreateSecretRefDTO, DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, SecretKindENUM, SignatureStrategyENUM, Trigger, TriggerDisabledReasonENUM, TriggerKindENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { TriggerPollScheduler } from './triggerPollScheduler.service.js';
import { MAX_EVENT_TYPES, MAX_EVENT_TYPE_LENGTH, SecretProvenanceENUM, awaitsVendorSecret } from './connectorWebhookTriggers.js';
import { TriggerCrudService } from './triggerCrud.service.js';
import { cronNext } from './scheduleCron.util.js';
import { fakeNewSecrets, fakeTransactionWithNewSecrets } from '../../../test/helpers/newSecrets.js';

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

/** A provisioned Stripe trigger: VENDOR_MINTED, real strategy, no secret yet. */
function vendorMintedRow(overrides: Partial<Trigger> = {}): Trigger {
  return makeRow({
    config: {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      signatureStrategy: SignatureStrategyENUM.STRIPE_V1,
      signatureHeader: 'Stripe-Signature',
      componentId: 'stripe.stripe_events_trigger',
      vendor: 'stripe',
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
    } as unknown as Record<string, unknown>,
    signingSecretRefId: null,
    ...overrides,
  });
}

// Repository mock typed so `mock.calls[i][j]` reads `unknown` (narrowable), not `any`.
type RepoMock<T extends object> = {
  findOne: jest.Mock<Promise<T | null>, unknown[]>;
  find: jest.Mock<Promise<T[]>, unknown[]>;
  save: jest.Mock<Promise<T>, unknown[]>;
};
type EmMock = { findOne: jest.Mock; update: jest.Mock; save: jest.Mock<Promise<Trigger>, unknown[]>; softDelete: jest.Mock<Promise<unknown>, unknown[]> };
type SecretRefsMock = {
  /** Stands in for the insert of a new secret. */
  create: jest.Mock<Promise<{ secretRefId: string }>, unknown[]>;
  softDelete: jest.Mock<Promise<{ hardDeleted: boolean }>, unknown[]>;
  transactionWithNewSecrets: jest.Mock;
};
type EventsMock = { sendMessage: jest.Mock<Promise<void>, unknown[]> };
type DataSourceMock = { transaction: jest.Mock };

/**
 * A QueryFailedError shaped exactly like the pg driver's 23505 — `code`,
 * `constraint` AND `table` copied onto the error, which is what the real driver
 * does (verified against a live Postgres: the error's own keys include
 * `code, constraint, table, detail, schema, …`).
 *
 * `table` matters: the first cut of the mapper matched only on the constraint
 * NAME and passed every synthetic test here while failing against real
 * Postgres, which reports the schema's actual index (`ux_triggers_flow_vertex_live`),
 * not the entity decorator's `UQ_triggers_flow_vertex`.
 */
function uniqueViolation(constraint: string, table = 'triggers'): QueryFailedError {
  const err = new QueryFailedError('INSERT INTO triggers', [], new Error('duplicate key value violates unique constraint'));
  Object.assign(err, { code: '23505', constraint, table });
  return err;
}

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
  const newSecrets = () => fakeNewSecrets(secretRefsService.create, {}, ORG_ID, ACTOR_ID);

  beforeEach(() => {
    em = {
      findOne: jest.fn((_cls: unknown, options: unknown) => triggers.findOne(options)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn<Promise<Trigger>, unknown[]>((_cls: unknown, data: unknown) => Promise.resolve({ ...makeRow(), ...(data as Partial<Trigger>) })),
      softDelete: jest.fn<Promise<unknown>, unknown[]>().mockResolvedValue({ affected: 1 }),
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

    events = { sendMessage: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined) };

    dataSource = {
      transaction: jest.fn((cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)),
    };

    const create = jest.fn<Promise<{ secretRefId: string }>, unknown[]>().mockResolvedValue({ secretRefId: 'new-ref-1' });
    secretRefsService = {
      create,
      transactionWithNewSecrets: fakeTransactionWithNewSecrets((work) => dataSource.transaction(work) as Promise<unknown>, create),
      softDelete: jest.fn<Promise<{ hardDeleted: boolean }>, unknown[]>().mockResolvedValue({ hardDeleted: false }),
    };

    service = new TriggerCrudService(
      triggers as unknown as Repository<Trigger>,
      triggersRead as unknown as Repository<Trigger>,
      flowsRead as unknown as Repository<Flow>,
      secretRefsService as unknown as SecretRefService,
      events as unknown as KFEventEmitterV2,
      dataSource as unknown as DataSource,
      {} as unknown as TriggerPollScheduler,
    );
  });

  describe('createForVertex', () => {
    it('mints both signing AND polling secrets when signatureStrategy is API_KEY', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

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
      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);
      expect(result.signingSecret).toBeNull();
      expect(result.pollingSecret).toBeNull();
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });

    // ─── HIGH-1: vendor-minted secrets are never platform-minted ───────────
    //
    // Stripe/Shopify/Zoom/Airtable/Notion/monday generate the signing secret
    // themselves. Minting one here gave us two one-way generators that could
    // never agree, so every real delivery 401'd — and the only user-reachable
    // workaround was downgrading the strategy to NONE (MED-2).

    it('mints NO signing secret for a VENDOR_MINTED trigger (the vendor owns that value)', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = {
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        signatureStrategy: SignatureStrategyENUM.STRIPE_V1,
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      } as unknown as WebhookTriggerConfig;

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(result.signingSecret).toBeNull();
      expect(result.row.signingSecretRefId).toBeNull();
      // Exactly one SecretRef, and it is the POLLING key — a platform-owned
      // credential for the run-status API that is never sent to the vendor.
      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      expect(createdSecretKind(secretRefsService.create.mock.calls[0])).toBe(SecretKindENUM.POLLING_SECRET);
      expect(result.pollingSecret).toMatch(/^[0-9a-f]{64}$/);
    });

    it('leaves the VENDOR_MINTED row on its real strategy — the unconfigured state is never NONE', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = {
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        signatureStrategy: SignatureStrategyENUM.STRIPE_V1,
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      } as unknown as WebhookTriggerConfig;

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      const saved = result.row.config;
      expect(saved['signatureStrategy']).toBe(SignatureStrategyENUM.STRIPE_V1);
      expect(saved['secretProvenance']).toBe(SecretProvenanceENUM.VENDOR_MINTED);
      // Never pre-marked as supplied — that flag is the intake path's alone.
      expect(saved['signingSecretSupplied']).toBeUndefined();
      expect(awaitsVendorSecret(saved)).toBe(true);
    });

    it('NEGATIVE CONTROL — a connector trigger that is NOT vendor-minted still gets a platform secret', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = {
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        signatureStrategy: SignatureStrategyENUM.API_KEY,
        signatureHeader: 'X-Gitlab-Token',
      };

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(result.signingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.row.signingSecretRefId).toBe('signing-ref-1');
    });

    it('RETURNS trigger.created as a pending emit with actorUserId in payload', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      expect(result.events).toEqual([
        {
          via: 'send',
          name: 'trigger.created',
          payload: expect.objectContaining({
            actorUserId: ACTOR_ID,
            organizationId: ORG_ID,
            flowId: FLOW_ID,
          }) as unknown,
        },
      ]);
    });

    // ─── roulette 2-2: nothing is emitted from inside the caller's transaction ──

    it('emits NOTHING itself — the caller owns the transaction and flushes after commit', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });

      await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      // An inline emit here would let a synchronous @OnEvent consumer (the audit
      // writer) durably record a trigger.created for a row the caller's
      // transaction then rolls back.
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    // ─── roulette 2-1: the SecretRef rows join the caller's transaction ────────

    it('creates BOTH secrets in the caller’s transaction with new secrets, and requires both before the first (no orphan on rollback)', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const secrets = newSecrets();
      const required = jest.spyOn(secrets, 'require');
      const created = jest.spyOn(secrets, 'create');

      await service.createForVertex(em as unknown as EntityManager, secrets, ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      expect(required).toHaveBeenCalledTimes(1);
      expect(Object.keys(required.mock.calls[0][0]).sort()).toEqual(created.mock.calls.map(([key]) => key).sort());
      expect(required.mock.invocationCallOrder[0]).toBeLessThan(created.mock.invocationCallOrder[0]);
      expect(dataSource.transaction).not.toHaveBeenCalled(); // none of its own
    });

    it('only the polling secret on the VENDOR_MINTED path', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = {
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        signatureStrategy: SignatureStrategyENUM.STRIPE_V1,
        secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      } as unknown as WebhookTriggerConfig;

      await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
    });

    // ─── roulette 2-5: eventTypes is bounded on the create path too (LOW-1) ────

    it('caps an over-long eventTypes array before it reaches the stored config', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, eventTypes: Array.from({ length: 5000 }, (_, i) => `evt.${i}`) } as unknown as WebhookTriggerConfig;

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(result.row.config['eventTypes']).toHaveLength(MAX_EVENT_TYPES);
    });

    it('drops over-long eventTypes elements on the create path', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, eventTypes: ['push', 'z'.repeat(MAX_EVENT_TYPE_LENGTH + 1)] } as unknown as WebhookTriggerConfig;

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(result.row.config['eventTypes']).toEqual(['push']);
    });

    it('NEGATIVE CONTROL — an ordinary eventTypes filter survives create unchanged', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      const config = { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, eventTypes: ['push', 'issue'] } as unknown as WebhookTriggerConfig;

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(result.row.config['eventTypes']).toEqual(['push', 'issue']);
    });

    it('leaves a config with no eventTypes key alone (does not invent an empty array)', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });

      const result = await service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID);

      expect(result.row.config['eventTypes']).toBeUndefined();
    });

    // ─── roulette 2-8: the residual insert race still lands a 409, not a 500 ───

    it('maps a per-vertex unique violation on the INSERT to the same 409 the precheck throws', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      em.save.mockRejectedValueOnce(uniqueViolation('ux_triggers_flow_vertex_live'));

      await expect(service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID)).rejects.toMatchObject({ response: { code: 'TRIGGER_VERTEX_TAKEN' } });
    });

    it('matches on the index NAME even when the driver reports no table', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      em.save.mockRejectedValueOnce(uniqueViolation('ux_triggers_flow_vertex_live', undefined));

      await expect(service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID)).rejects.toMatchObject({ response: { code: 'TRIGGER_VERTEX_TAKEN' } });
    });

    it('NEGATIVE CONTROL — a unique violation on ANOTHER table is not disguised as a vertex conflict', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      // e.g. the secret_refs (organizationId, name) collision, which has its own
      // dedicated error and must not be reported as "vertex already has a trigger".
      em.save.mockRejectedValueOnce(uniqueViolation('UQ_secret_refs_org_name', 'secret_refs'));

      await expect(service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID)).rejects.not.toBeInstanceOf(ConflictException);
    });

    it('NEGATIVE CONTROL — a non-23505 database error propagates untouched', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'signing-ref-1' }).mockResolvedValueOnce({ secretRefId: 'polling-ref-1' });
      em.save.mockRejectedValueOnce(new Error('connection terminated'));

      await expect(service.createForVertex(em as unknown as EntityManager, newSecrets(), ORG_ID, FLOW_ID, 'v1', ACTOR_ID)).rejects.toThrow('connection terminated');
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
      // ... and it is the one that inserts the new secret and saves the row.
      expect(secretRefsService.transactionWithNewSecrets).toHaveBeenCalledTimes(1);
      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      expect(em.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ signingSecretRefId: 'sig-new' }));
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

    it('refuses to rotate a VENDOR_MINTED signing secret (it would break a working trigger)', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow({ signingSecretRefId: 'sig-vendor' }));

      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotateSecret: true }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_rotate_vendor_minted_secret' } });
      // Guard runs BEFORE any Vault write — no orphaned SecretRef.
      expect(secretRefsService.create).not.toHaveBeenCalled();
      expect(secretRefsService.softDelete).not.toHaveBeenCalled();
    });

    it('still rotates the POLLING key on a VENDOR_MINTED trigger (platform-owned credential)', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow({ signingSecretRefId: 'sig-vendor', pollingSecretRefId: 'poll-old' }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'poll-new' });

      const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { rotatePollingSecret: true }, ACTOR_ID);

      expect(result.pollingSecret).toBeTruthy();
      expect(createdSecretKind(secretRefsService.create.mock.calls[0])).toBe(SecretKindENUM.POLLING_SECRET);
    });

    // ─── MED-2: the connector signature config is table-owned ─────────────

    describe('connector-managed signature config (MED-2)', () => {
      /** A GitLab connector row exactly as TriggerSyncService provisions it. */
      function connectorRow(overrides: Record<string, unknown> = {}): Trigger {
        return makeRow({
          config: {
            ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
            signatureStrategy: SignatureStrategyENUM.API_KEY,
            signatureHeader: 'X-Gitlab-Token',
            timestampHeader: null,
            vendor: 'gitlab',
            componentId: 'gitlab.gitlab_webhook_trigger',
            ...overrides,
          } as unknown as Record<string, unknown>,
        });
      }

      it('REFUSES the downgrade to NONE — the escape hatch that turned a verified endpoint into unauthenticated invocation', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.NONE } }, ACTOR_ID)).rejects.toMatchObject({
          response: { error: 'connector_trigger_signature_is_managed', fields: ['signatureStrategy'] },
        });
        // Nothing persisted, nothing emitted — the row is untouched.
        expect(em.save).not.toHaveBeenCalled();
        expect(events.sendMessage).not.toHaveBeenCalled();
      });

      it('REFUSES any other strategy substitution, not just NONE', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.HMAC_SHA256 } }, ACTOR_ID)).rejects.toMatchObject({
          response: { error: 'connector_trigger_signature_is_managed' },
        });
      });

      it('REFUSES a header swap that would make verification read an attacker-chosen header', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureHeader: 'X-Attacker' } }, ACTOR_ID)).rejects.toMatchObject({
          response: { error: 'connector_trigger_signature_is_managed', fields: ['signatureHeader'] },
        });
      });

      it('REFUSES an unsigned timestampHeader being introduced, and a widened replay window, and a vendor retag', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());
        for (const patch of [{ timestampHeader: 'X-Fake-Ts' }, { replayWindowSeconds: 86400 }, { vendor: 'not-gitlab' }]) {
          await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: patch }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'connector_trigger_signature_is_managed' } });
        }
      });

      it('reports every offending field at once', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.NONE, signatureHeader: 'X-Attacker' } }, ACTOR_ID)).rejects.toMatchObject({
          response: { fields: ['signatureStrategy', 'signatureHeader'] },
        });
      });

      it('ALLOWS a patch that restates the authoritative values (an idempotent client echo is not a change)', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.API_KEY, signatureHeader: 'X-Gitlab-Token', timestampHeader: null, vendor: 'gitlab' } }, ACTOR_ID)).resolves.toBeDefined();
      });

      it('refuses event types that the step of the flow decides, and takes the stored ones again (svc-1006-01)', async () => {
        triggers.findOne.mockResolvedValue(connectorRow({ eventTypes: ['push'] }));

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: ['issue'] } }, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'event_types_follow_the_flow' } });
        expect(em.save).not.toHaveBeenCalled();
        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: ['push'] } }, ACTOR_ID)).resolves.toBeDefined();
      });

      it('takes event types for Slack, whose step offers none', async () => {
        triggers.findOne.mockResolvedValue(makeRow({ config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, componentId: 'slack.slack_events_trigger' } as unknown as Record<string, unknown> }));

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: ['message'] } }, ACTOR_ID);

        expect(result.config['eventTypes']).toEqual(['message']);
      });

      it('ALLOWS non-signature config fields (maxBodyBytes, captureBody) on a connector row', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { maxBodyBytes: 2048, captureBody: true } }, ACTOR_ID);

        expect(result.config['maxBodyBytes']).toBe(2048);
        expect(result.config['signatureStrategy']).toBe(SignatureStrategyENUM.API_KEY);
      });

      it('resolves an unstated key to the PLATFORM default — echoing 300s on a vendor the table is silent about is not a change', async () => {
        // ADP declares no replayWindowSeconds, so the authoritative value is the
        // platform default that every provisioned row actually carries. A bare
        // table lookup would have rejected this legitimate echo.
        triggers.findOne.mockResolvedValue(connectorRow());

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { replayWindowSeconds: DEFAULT_WEBHOOK_TRIGGER_CONFIG.replayWindowSeconds } }, ACTOR_ID)).resolves.toBeDefined();
      });

      it('fails CLOSED for a componentId the current runner pin no longer carries (no authority to compare against)', async () => {
        triggers.findOne.mockResolvedValue(connectorRow({ componentId: 'retired.retired_trigger' }));

        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.NONE } }, ACTOR_ID)).rejects.toMatchObject({
          response: { error: 'connector_trigger_signature_is_managed' },
        });
      });

      it('NEGATIVE CONTROL — a GENERIC webhook row (no componentId) may still change its strategy', async () => {
        // Generic rows derive their strategy from the canvas requireSignature
        // toggle and are reconciled on every flow save; locking them here would
        // break that path.
        triggers.findOne.mockResolvedValue(makeRow());

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.API_KEY } }, ACTOR_ID);

        expect(result.config['signatureStrategy']).toBe(SignatureStrategyENUM.API_KEY);
      });

      it('refuses a webhook that takes requests of anybody, on create and on PATCH (D67, svc-938-01)', async () => {
        const open = { signatureStrategy: SignatureStrategyENUM.NONE };
        const refusal = { response: { code: 'WEBHOOK_SIGNATURE_REQUIRED' } };
        triggers.findOne.mockResolvedValue(makeRow());
        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: open }, ACTOR_ID)).rejects.toMatchObject(refusal);
        // One that has it from before can still be renamed or switched off.
        triggers.findOne.mockResolvedValue(makeRow({ config: open }));
        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: false }, ACTOR_ID)).resolves.toMatchObject({ enabled: false });
        triggers.findOne.mockResolvedValue(null);
        em.save.mockClear();
        await expect(service.create(ORG_ID, FLOW_ID, { vertexId: 'v1', kind: TriggerKindENUM.WEBHOOK, config: open }, ACTOR_ID)).rejects.toMatchObject(refusal);
        expect(em.save).not.toHaveBeenCalled();
      });

      it('uses the LIVE override table as the authority, not a hardcoded copy (calendly keeps its 180s window)', async () => {
        triggers.findOne.mockResolvedValue(
          makeRow({
            config: {
              ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
              signatureStrategy: SignatureStrategyENUM.CALENDLY_V1,
              signatureHeader: 'Calendly-Webhook-Signature',
              timestampHeader: null,
              replayWindowSeconds: 180,
              vendor: 'calendly',
              componentId: 'calendly.calendly_events_trigger',
            } as unknown as Record<string, unknown>,
          }),
        );

        // 300 is the platform default and would be a widening — refused.
        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { replayWindowSeconds: 300 } }, ACTOR_ID)).rejects.toMatchObject({ response: { fields: ['replayWindowSeconds'] } });
        // The table's own 180 is an echo — allowed.
        await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { replayWindowSeconds: 180 } }, ACTOR_ID)).resolves.toBeDefined();
      });
    });

    // ─── LOW-1: both write paths bound eventTypes identically ─────────────

    describe('eventTypes bounds on the PATCH path (LOW-1)', () => {
      it('caps an over-long eventTypes array (the DTO has no @ArrayMaxSize)', async () => {
        triggers.findOne.mockResolvedValue(makeRow());

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: Array.from({ length: 5000 }, (_, i) => `evt.${i}`) } }, ACTOR_ID);

        expect(result.config['eventTypes']).toHaveLength(MAX_EVENT_TYPES);
      });

      it('drops over-long elements', async () => {
        triggers.findOne.mockResolvedValue(makeRow());

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: ['push', 'z'.repeat(MAX_EVENT_TYPE_LENGTH + 1)] } }, ACTOR_ID);

        expect(result.config['eventTypes']).toEqual(['push']);
      });

      it('REGRESSION — an ordinary filter list survives the patch unchanged', async () => {
        triggers.findOne.mockResolvedValue(makeRow());

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: ['push', 'issue'] } }, ACTOR_ID);

        expect(result.config['eventTypes']).toEqual(['push', 'issue']);
      });

      it('leaves a stored eventTypes alone when the patch does not mention it', async () => {
        triggers.findOne.mockResolvedValue(makeRow({ config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, eventTypes: ['push'] } as unknown as Record<string, unknown> }));

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { maxBodyBytes: 2048 } }, ACTOR_ID);

        expect(result.config['eventTypes']).toEqual(['push']);
      });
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

    // ── trig-3: the post-commit emit is a degrade, not a gate ──────────────
    // The trigger row (and any rotated secret ref) is durably committed BEFORE
    // this emit. `KFEventEmitterV2.sendMessage` runs its EventEmitter2 listeners
    // synchronously, so a throwing listener would otherwise surface as a failed
    // PATCH — and a client that retries a rotation on that 5xx would mint a
    // SECOND signing secret and orphan the one it just rotated to.
    it('warn-and-continues when the trigger.updated emit throws — the committed mutation still succeeds', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        triggers.findOne.mockResolvedValue(makeRow());
        events.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { name: 'renamed' }, ACTOR_ID);

        // Resolves to the persisted response — the emit failure never propagates.
        expect(result.triggerId).toBe(TRIGGER_ID);
        const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('trigger.updated');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  // ─── HIGH-1: the vendor-secret intake path ───────────────────────────────

  describe('setSigningSecret', () => {
    const VENDOR_SECRET = 'whsec_9d1f4b7a2c8e6501fa3b9c7d2e4f6a80';

    it('stores the operator-pasted plaintext verbatim as a WEBHOOK_SECRET SecretRef', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow());
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID);

      expect(secretRefsService.create).toHaveBeenCalledTimes(1);
      const dto = secretRefsService.create.mock.calls[0][1] as CreateSecretRefDTO;
      // Verbatim: any mangling here silently breaks every delivery.
      expect(dto.value).toBe(VENDOR_SECRET);
      expect(dto.kind).toBe(SecretKindENUM.WEBHOOK_SECRET);
      // Org-scoped write, same as every other tenant mutation on this service.
      expect(secretRefsService.create.mock.calls[0][0]).toBe(ORG_ID);
    });

    it('flips the row out of the awaiting state and points it at the new ref', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow());
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID);

      const savedRow = em.save.mock.calls[0][1] as Trigger;
      expect(savedRow.signingSecretRefId).toBe('sig-vendor');
      expect(awaitsVendorSecret(savedRow.config)).toBe(false);
      // Provenance itself is table-owned and must survive untouched.
      expect(savedRow.config['secretProvenance']).toBe(SecretProvenanceENUM.VENDOR_MINTED);
    });

    it('never returns the plaintext — the method resolves to void', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow());
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID)).resolves.toBeUndefined();
    });

    it('emits trigger.signing_secret_set (auditable, value-free)', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow());
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID);

      expect(events.sendMessage).toHaveBeenCalledWith('trigger.signing_secret_set', expect.objectContaining({ triggerId: TRIGGER_ID, organizationId: ORG_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID }));
      const payload = events.sendMessage.mock.calls[0][1] as Record<string, unknown>;
      expect(Object.values(payload)).not.toContain(VENDOR_SECRET);
    });

    it('archives a superseded ref only AFTER the trigger row has moved off it (FK RESTRICT ordering)', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow({ signingSecretRefId: 'sig-previous' }));
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID);

      expect(secretRefsService.softDelete).toHaveBeenCalledWith(ORG_ID, 'sig-previous', ACTOR_ID);
      expect(secretRefsService.softDelete.mock.invocationCallOrder[0]).toBeGreaterThan(em.save.mock.invocationCallOrder[0]);
    });

    it('writes the SecretRef inside the same transaction as the trigger save (no orphan on failure)', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow());
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(secretRefsService.transactionWithNewSecrets).toHaveBeenCalledTimes(1);
      expect(em.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ signingSecretRefId: 'sig-vendor' }));
    });

    // ── The refusals that keep the generic server-minted path strong ───────

    it('REFUSES a supplied secret on a PLATFORM_MINTED trigger (no weak hand-picked secret on the generic path)', async () => {
      // makeRow()'s default config carries no `secretProvenance` — the
      // platform-minted shape every generic webhook trigger has.
      triggers.findOne.mockResolvedValue(makeRow());

      await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, 'hunter2-hunter2-hunter2', ACTOR_ID)).rejects.toMatchObject({ response: { error: 'trigger_secret_is_platform_minted' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
      expect(em.save).not.toHaveBeenCalled();
    });

    it('REFUSES a caller-asserted provenance — the flag is table-owned, not request-owned', async () => {
      // A caller cannot smuggle `secretProvenance` in: `WebhookTriggerConfigDTO`
      // has no such field and the global ValidationPipe runs
      // forbidNonWhitelisted. This pins the service half of that contract:
      // the decision is read off the PERSISTED row, never off the request.
      triggers.findOne.mockResolvedValue(makeRow({ config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, secretProvenance: 'vendor_minted' } as unknown as Record<string, unknown> }));

      await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'trigger_secret_is_platform_minted' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });

    it('REFUSES on a NONE-strategy trigger (nothing would ever verify it)', async () => {
      triggers.findOne.mockResolvedValue(
        vendorMintedRow({
          config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, signatureStrategy: SignatureStrategyENUM.NONE, secretProvenance: SecretProvenanceENUM.VENDOR_MINTED } as unknown as Record<string, unknown>,
        }),
      );

      await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_set_secret_for_none_strategy' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });

    it('REFUSES on a SCHEDULE trigger (carries no signing secret at all)', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ kind: TriggerKindENUM.SCHEDULE }));

      await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID)).rejects.toMatchObject({ response: { error: 'cannot_set_secret_on_schedule_trigger' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
    });

    it('404s without writing anything when the trigger is not in this (org, flow)', async () => {
      triggers.findOne.mockResolvedValue(null);

      await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID)).rejects.toThrow(NotFoundException);
      expect(secretRefsService.create).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('scopes the lookup by organizationId AND flowId (no cross-org secret injection)', async () => {
      triggers.findOne.mockResolvedValue(vendorMintedRow());
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });

      await service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID);

      expect(triggers.findOne).toHaveBeenCalledWith({ where: { triggerId: TRIGGER_ID, organizationId: ORG_ID, flowId: FLOW_ID } });
    });

    // ── trig-3: the emit is post-commit; a throwing listener must not turn a
    // durably-stored vendor secret into a 5xx that provokes a re-supply retry.
    it('warn-and-continues when the trigger.signing_secret_set emit throws — the stored secret still resolves void', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        triggers.findOne.mockResolvedValue(vendorMintedRow());
        secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-vendor' });
        events.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

        await expect(service.setSigningSecret(ORG_ID, FLOW_ID, TRIGGER_ID, VENDOR_SECRET, ACTOR_ID)).resolves.toBeUndefined();

        const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('trigger.signing_secret_set');
      } finally {
        warnSpy.mockRestore();
      }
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
      expect(em.softDelete).not.toHaveBeenCalled();
    });

    // ─── roulette 2-4: DELETE actually deletes ─────────────────────────────

    it('sets deletedDate — not just enabled=false — so the row leaves every ordinary read', async () => {
      await service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID);

      // `deletedDate` is a @DeleteDateColumn, so this is what makes list()/
      // findOne()/WebhookIngressService's lookup stop returning the row, and
      // what frees the vertex under the partial unique index. Flipping only
      // `enabled` left the "deleted" trigger fully live and PATCH-resurrectable.
      expect(em.softDelete).toHaveBeenCalledWith(Trigger, { triggerId: TRIGGER_ID, organizationId: ORG_ID, flowId: FLOW_ID });
    });

    it('also persists enabled=false, so a withDeleted() read still sees an inert row', async () => {
      await service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID);

      expect(em.update).toHaveBeenCalledWith(Trigger, { triggerId: TRIGGER_ID, organizationId: ORG_ID, flowId: FLOW_ID }, { enabled: false });
    });

    it('scopes the soft-delete by org AND flow, never a bare PK (org-filter-guard anti-pattern)', async () => {
      await service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID);

      const criteria = em.softDelete.mock.calls[0][1] as Record<string, unknown>;
      expect(criteria).toHaveProperty('organizationId', ORG_ID);
      expect(criteria).toHaveProperty('flowId', FLOW_ID);
    });

    it('runs the enabled flip and the delete in ONE transaction (never half-deleted)', async () => {
      await service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(triggers.save).not.toHaveBeenCalled();
    });

    // ── trig-3: the row is already soft-deleted in the committed tx; the emit
    // failing must not surface as a 5xx (a retry would just re-run the delete).
    it('warn-and-continues when the trigger.deleted emit throws — the committed delete still resolves void', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        events.sendMessage.mockRejectedValueOnce(new Error('event bus down'));

        await expect(service.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID)).resolves.toBeUndefined();

        // The row was still soft-deleted; only the post-commit announce degraded.
        expect(em.softDelete).toHaveBeenCalledWith(Trigger, { triggerId: TRIGGER_ID, organizationId: ORG_ID, flowId: FLOW_ID });
        const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('trigger.deleted');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  // ─── trig-2: POLLING scheduler wiring in update()/softDelete() ──────────────
  //
  // Every other spec constructs the service with an empty pollScheduler, so the
  // POLLING branches in update() (schedule on enable /
  // unschedule on disable) and softDelete() (unschedule on delete) were never
  // exercised. This block builds the service WITH a mocked TriggerPollScheduler
  // and drives a POLLING-kind loaded row to close that regression gap. The
  // create path never persists POLLING rows, so the row is mocked directly.
  describe('POLLING scheduler wiring (trig-2)', () => {
    type PollSchedulerMock = {
      scheduleTrigger: jest.Mock<Promise<void>, unknown[]>;
      unscheduleTrigger: jest.Mock<Promise<void>, unknown[]>;
    };
    let pollScheduler: PollSchedulerMock;
    let scheduledService: TriggerCrudService;
    const pollingConfig = { intervalSeconds: 300 } as unknown as Record<string, unknown>;

    beforeEach(() => {
      pollScheduler = {
        scheduleTrigger: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined),
        unscheduleTrigger: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined),
      };
      scheduledService = new TriggerCrudService(
        triggers as unknown as Repository<Trigger>,
        triggersRead as unknown as Repository<Trigger>,
        flowsRead as unknown as Repository<Flow>,
        secretRefsService as unknown as SecretRefService,
        events as unknown as KFEventEmitterV2,
        dataSource as unknown as DataSource,
        pollScheduler as unknown as TriggerPollScheduler,
      );
    });

    it('update() (re)schedules the poll job for an ENABLED polling trigger with its id/org/config', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ kind: TriggerKindENUM.POLLING, enabled: true, config: pollingConfig }));

      await scheduledService.update(ORG_ID, FLOW_ID, TRIGGER_ID, { name: 'renamed' }, ACTOR_ID);

      expect(pollScheduler.scheduleTrigger).toHaveBeenCalledTimes(1);
      expect(pollScheduler.scheduleTrigger).toHaveBeenCalledWith(expect.objectContaining({ triggerId: TRIGGER_ID, organizationId: ORG_ID, config: pollingConfig }));
      expect(pollScheduler.unscheduleTrigger).not.toHaveBeenCalled();
    });

    it('update() unschedules the poll job when a polling trigger is disabled', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ kind: TriggerKindENUM.POLLING, enabled: true, config: pollingConfig }));

      await scheduledService.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: false }, ACTOR_ID);

      expect(pollScheduler.unscheduleTrigger).toHaveBeenCalledWith(TRIGGER_ID);
      expect(pollScheduler.scheduleTrigger).not.toHaveBeenCalled();
    });

    it('softDelete() unschedules the poll job for a polling trigger', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ kind: TriggerKindENUM.POLLING, config: pollingConfig }));

      await scheduledService.softDelete(ORG_ID, FLOW_ID, TRIGGER_ID, ACTOR_ID);

      expect(pollScheduler.unscheduleTrigger).toHaveBeenCalledWith(TRIGGER_ID);
    });

    it('a WEBHOOK trigger never touches the poll scheduler (kind-gated)', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ kind: TriggerKindENUM.WEBHOOK, enabled: true }));

      await scheduledService.update(ORG_ID, FLOW_ID, TRIGGER_ID, { name: 'renamed' }, ACTOR_ID);

      expect(pollScheduler.scheduleTrigger).not.toHaveBeenCalled();
      expect(pollScheduler.unscheduleTrigger).not.toHaveBeenCalled();
    });
  });

  // ─── roulette 2-10: create()'s webhook-branch orchestration ────────────────
  //
  // The public webhook create() path had no direct unit coverage at all: the
  // flow-404, the TRIGGER_VERTEX_TAKEN 409 and the W3 in-transaction scalar
  // patch were exercised only indirectly, and the SCHEDULE sibling of that same
  // W3 fix had quietly regressed (2-3) with nothing to catch it.

  describe('create() — WEBHOOK branch orchestration', () => {
    const webhookDto = { vertexId: 'v1', kind: TriggerKindENUM.WEBHOOK } as const;

    beforeEach(() => {
      // No trigger on this vertex yet; both secrets mint cleanly.
      triggers.findOne.mockResolvedValue(null);
      secretRefsService.create.mockResolvedValue({ secretRefId: 'ref-1' });
    });

    it('404s when the flow is not in this org, before minting anything', async () => {
      flowsRead.findOne.mockResolvedValue(null);

      await expect(service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID)).rejects.toThrow(NotFoundException);
      expect(secretRefsService.create).not.toHaveBeenCalled();
      expect(em.save).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('409s TRIGGER_VERTEX_TAKEN when the vertex already has a trigger, before minting anything', async () => {
      triggers.findOne.mockResolvedValue(makeRow());

      await expect(service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID)).rejects.toMatchObject({ response: { code: 'TRIGGER_VERTEX_TAKEN' } });
      expect(secretRefsService.create).not.toHaveBeenCalled();
      expect(em.save).not.toHaveBeenCalled();
    });

    it('rejects a kind the phase does not support, before touching the flow', async () => {
      await expect(service.create(ORG_ID, FLOW_ID, { vertexId: 'v1', kind: TriggerKindENUM.QUEUE }, ACTOR_ID)).rejects.toMatchObject({ response: { code: 'UNSUPPORTED_TRIGGER_KIND' } });
      expect(flowsRead.findOne).not.toHaveBeenCalled();
    });

    // ── 2-8: the duplicate precheck reads the WRITER ──────────────────────

    it('runs the duplicate precheck against the WRITER, not the read replica', async () => {
      await service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID);

      // Replica lag on a check-then-insert widens the TOCTOU window: a trigger
      // created moments ago can be invisible on the replica, so the precheck
      // passes and the INSERT hits the unique index — a 500 where the whole
      // point of the precheck was a clean 409.
      expect(triggers.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID, flowId: FLOW_ID, vertexId: 'v1' } });
      expect(triggersRead.findOne).not.toHaveBeenCalled();
    });

    it('a raced INSERT that loses the unique index still answers 409, not 500', async () => {
      em.save.mockRejectedValueOnce(uniqueViolation('ux_triggers_flow_vertex_live'));

      await expect(service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID)).rejects.toMatchObject({ response: { code: 'TRIGGER_VERTEX_TAKEN' } });
    });

    // ── W3: the row and its scalar patch are atomic ───────────────────────

    it('applies the optional name/enabled patch INSIDE the transaction (W3)', async () => {
      await service.create(ORG_ID, FLOW_ID, { ...webhookDto, name: 'My hook', enabled: false }, ACTOR_ID);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(triggers.save).not.toHaveBeenCalled(); // never a second, non-transactional save
      const lastSaved = em.save.mock.calls[em.save.mock.calls.length - 1][1] as Trigger;
      expect(lastSaved.name).toBe('My hook');
      expect(lastSaved.enabled).toBe(false);
    });

    it('skips the extra save entirely when neither name nor enabled was supplied', async () => {
      await service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID);

      expect(em.save).toHaveBeenCalledTimes(1);
    });

    // ── 2-2: the event is flushed AFTER the transaction, never inside ──────

    it('emits trigger.created only AFTER the transaction callback has resolved', async () => {
      let emittedInsideTx = false;
      dataSource.transaction.mockImplementation(async (cb: (em: EntityManager) => Promise<unknown>) => {
        const out = await cb(em as unknown as EntityManager);
        emittedInsideTx = events.sendMessage.mock.calls.length > 0;
        return out;
      });

      await service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID);

      expect(emittedInsideTx).toBe(false);
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.created', expect.objectContaining({ organizationId: ORG_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID }));
    });

    it('emits NOTHING when the transaction rolls back (no phantom trigger.created)', async () => {
      dataSource.transaction.mockRejectedValueOnce(new Error('rolled back'));

      await expect(service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID)).rejects.toThrow('rolled back');
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('returns both plaintexts exactly once', async () => {
      secretRefsService.create.mockResolvedValueOnce({ secretRefId: 'sig-1' }).mockResolvedValueOnce({ secretRefId: 'poll-1' });

      const result = await service.create(ORG_ID, FLOW_ID, webhookDto, ACTOR_ID);

      expect(result.signingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.pollingSecret).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  // ─── roulette 2-9: re-enabling a SCHEDULE reseeds nextFireAt ───────────────

  describe('update() — SCHEDULE enable transition reseeds nextFireAt', () => {
    /** A schedule paused long ago: nextFireAt is far in the past. */
    const STALE = new Date('2020-01-01T00:00:00.000Z');
    const scheduleRow = (overrides: Partial<Trigger> = {}) =>
      makeRow({
        kind: TriggerKindENUM.SCHEDULE,
        enabled: false,
        nextFireAt: STALE,
        config: { mode: 'cron', cron: '0 9 * * *', timezone: 'UTC', overlapPolicy: 'SKIP' },
        signingSecretRefId: null,
        ...overrides,
      });

    it('recomputes nextFireAt from the cron when a disabled schedule is re-enabled', async () => {
      triggers.findOne.mockResolvedValue(scheduleRow());

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: true }, ACTOR_ID);

      // SchedulePoller fires ANY enabled row whose nextFireAt is past — once,
      // then advances. Without the reseed, a schedule paused for weeks fires a
      // surprise catch-up run on the very next poller tick.
      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt).not.toEqual(STALE);
      expect(saved.nextFireAt!.getTime()).toBeGreaterThan(Date.now());
      expect(saved.nextFireAt).toEqual(cronNext('0 9 * * *', 'UTC', new Date()));
    });

    it('honours the row timezone when reseeding', async () => {
      triggers.findOne.mockResolvedValue(scheduleRow({ config: { mode: 'cron', cron: '0 9 * * *', timezone: 'America/New_York' } as unknown as Record<string, unknown> }));

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: true }, ACTOR_ID);

      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt).toEqual(cronNext('0 9 * * *', 'America/New_York', new Date()));
    });

    it('NEGATIVE CONTROL — an already-enabled schedule keeps its nextFireAt (no drift on unrelated patches)', async () => {
      const future = new Date(Date.now() + 3_600_000);
      triggers.findOne.mockResolvedValue(scheduleRow({ enabled: true, nextFireAt: future }));

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { name: 'renamed' }, ACTOR_ID);

      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt).toEqual(future);
    });

    it('NEGATIVE CONTROL — DISABLING a schedule leaves nextFireAt untouched', async () => {
      const future = new Date(Date.now() + 3_600_000);
      triggers.findOne.mockResolvedValue(scheduleRow({ enabled: true, nextFireAt: future }));

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: false }, ACTOR_ID);

      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt).toEqual(future);
    });

    it('NEGATIVE CONTROL — a WEBHOOK row re-enabled is not given a nextFireAt', async () => {
      triggers.findOne.mockResolvedValue(makeRow({ enabled: false, nextFireAt: null }));

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: true }, ACTOR_ID);

      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt ?? null).toBeNull();
    });

    it('keeps the stored nextFireAt (and does not throw) when the config has no usable cron', async () => {
      triggers.findOne.mockResolvedValue(scheduleRow({ config: { mode: 'cron', timezone: 'UTC' } as unknown as Record<string, unknown> }));

      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: true }, ACTOR_ID)).resolves.toBeDefined();
      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt).toEqual(STALE);
    });

    it('keeps the stored nextFireAt (and does not throw) when the cron is unparseable', async () => {
      triggers.findOne.mockResolvedValue(scheduleRow({ config: { mode: 'cron', cron: 'not a cron', timezone: 'UTC' } as unknown as Record<string, unknown> }));

      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled: true }, ACTOR_ID)).resolves.toBeDefined();
      const saved = em.save.mock.calls[0][1] as Trigger;
      expect(saved.nextFireAt).toEqual(STALE);
    });
  });

  describe('who switched the trigger off (svc-058-01, svc-117-02)', () => {
    const past = new Date(0);
    const off = (overrides: Partial<Trigger> = {}) => makeRow({ kind: TriggerKindENUM.SCHEDULE, enabled: false, disabledReason: TriggerDisabledReasonENUM.FLOW_DELETED, nextFireAt: past, config: { cron: '0 9 * * *', timezone: 'UTC' }, ...overrides });
    let update: jest.Mock;
    beforeEach(() => {
      update = jest.fn().mockResolvedValue({ affected: 1 });
      Object.assign(triggers, { update });
    });

    it.each([true, false])('a person who sets enabled=%s takes the decision over', async (enabled) => {
      triggers.findOne.mockResolvedValue(off());
      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { enabled }, ACTOR_ID);
      expect(em.save.mock.calls[0][1]).toMatchObject({ enabled, disabledReason: null });
    });

    it('resume() switches on what the product switched off, without a run for the time in between', async () => {
      await service.resume(off(), ACTOR_ID);
      expect(update).toHaveBeenCalledWith(
        { triggerId: TRIGGER_ID, organizationId: ORG_ID, enabled: false, disabledReason: TriggerDisabledReasonENUM.FLOW_DELETED },
        { enabled: true, disabledReason: null, nextFireAt: cronNext('0 9 * * *', 'UTC', new Date()) },
      );
      expect(events.sendMessage).toHaveBeenCalledWith('trigger.updated', { triggerId: TRIGGER_ID, organizationId: ORG_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID });
    });

    it('resume() leaves a trigger that a person switched off, also one switched off in the meantime', async () => {
      await service.resume(off({ disabledReason: null }), ACTOR_ID);
      expect(update).not.toHaveBeenCalled();
      update.mockResolvedValue({ affected: 0 });
      await service.resume(off(), ACTOR_ID);
      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });
});
