import { NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { CreateSecretRefDTO, DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, SecretKindENUM, SignatureStrategyENUM, Trigger, TriggerKindENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { MAX_EVENT_TYPES, MAX_EVENT_TYPE_LENGTH, SecretProvenanceENUM, awaitsVendorSecret } from './connectorWebhookTriggers.js';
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

      const result = await service.createForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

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

      const result = await service.createForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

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

      const result = await service.createForVertex(em as unknown as EntityManager, ORG_ID, FLOW_ID, 'v1', ACTOR_ID, config);

      expect(result.signingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.row.signingSecretRefId).toBe('signing-ref-1');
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
      const createCall = secretRefsService.create.mock.calls[0];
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

      it('ALLOWS non-signature config fields (eventTypes, maxBodyBytes, captureBody) on a connector row', async () => {
        triggers.findOne.mockResolvedValue(connectorRow());

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { eventTypes: ['push'], maxBodyBytes: 2048, captureBody: true } }, ACTOR_ID);

        expect(result.config['eventTypes']).toEqual(['push']);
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

        const result = await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, { config: { signatureStrategy: SignatureStrategyENUM.NONE } }, ACTOR_ID);

        expect(result.config['signatureStrategy']).toBe(SignatureStrategyENUM.NONE);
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
      const createCall = secretRefsService.create.mock.calls[0];
      expect(createCall[createCall.length - 1]).toBe(em);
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
