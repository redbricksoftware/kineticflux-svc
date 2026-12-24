import type { TriggerPollScheduler } from './triggerPollScheduler.service.js';
import { plainToInstance } from 'class-transformer';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { CreateTriggerDTO, DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, SignatureStrategyENUM, Trigger, TriggerKindENUM, UpdateTriggerDTO } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { SecretProvenanceENUM } from './connectorWebhookTriggers.js';
import { TriggerCrudService } from './triggerCrud.service.js';
import { fakeTransactionWithNewSecrets } from '../../../test/helpers/newSecrets.js';

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const TRIGGER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ACTOR_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

/**
 * A live, fully-configured Slack connector trigger as `TriggerSyncService`
 * provisions it: the signature slice from the override table, an operator-
 * supplied vendor secret, and a user-authored event filter.
 */
function slackRow(): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    vertexId: 'v1',
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Slack-Signature',
      timestampHeader: 'X-Slack-Request-Timestamp',
      replayWindowSeconds: 300,
      maxBodyBytes: 2_097_152,
      vendor: 'slack',
      captureBody: true,
      componentId: 'slack.slack_events_trigger',
      secretProvenance: SecretProvenanceENUM.VENDOR_MINTED,
      signingSecretSupplied: true,
      eventTypes: ['app_mention'],
    } as unknown as Record<string, unknown>,
    signingSecretRefId: 'sig-ref-1',
    pollingSecretRefId: 'poll-ref-1',
  } as unknown as Trigger;
}

/**
 * A generic (non-connector) webhook row: no `componentId`, so MED-2's
 * connector-managed guard does not apply and the signature slice is
 * client-editable.
 */
function genericRow(): Trigger {
  return {
    ...slackRow(),
    config: {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Kf-Signature',
      timestampHeader: 'X-Kf-Timestamp',
      maxBodyBytes: 4_194_304,
    },
  };
}

/**
 * The DTO instance Nest's global `ValidationPipe` hands the service.
 *
 * This is the whole point of the suite: the pipe runs `plainToInstance` with
 * `transform: true`, and shared-dto compiles to `target: ES2022`, so
 * `useDefineForClassFields` is on and `new WebhookTriggerConfigDTO()` defines
 * EVERY declared property as an own key valued `undefined` — including the
 * eight the client never sent. A hand-written object literal (`{ config: {...} }`,
 * which every other spec in this directory passes) carries only the keys the
 * test author typed and therefore CANNOT reproduce the merge bug. Build the DTO
 * the way the request pipeline actually builds it or these assertions are
 * vacuous.
 */
function asPatchDto(body: Record<string, unknown>): UpdateTriggerDTO {
  return plainToInstance(UpdateTriggerDTO, body);
}

function asCreateDto(body: Record<string, unknown>): CreateTriggerDTO {
  return plainToInstance(CreateTriggerDTO, body);
}

describe('TriggerCrudService — stored-config merge does not wipe unsent fields', () => {
  let service: TriggerCrudService;
  let triggers: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock };
  let em: { findOne: jest.Mock; update: jest.Mock; save: jest.Mock; softDelete: jest.Mock };
  let flowsRead: { findOne: jest.Mock };

  /** The `config` blob as it was handed to `em.save(Trigger, ...)`. */
  function savedConfig(): Record<string, unknown> {
    const call = em.save.mock.calls.at(-1) as [unknown, { config?: Record<string, unknown> }] | undefined;
    return call?.[1]?.config ?? {};
  }

  /**
   * The blob as Postgres would hold it. `JSON.stringify` drops undefined-valued
   * keys, so an in-memory `{ signatureStrategy: undefined }` is indistinguishable
   * from a deleted key once it reaches the jsonb column — asserting on the
   * round-tripped value is what makes "wiped" mean the same thing here as it
   * does in the database.
   */
  function persistedConfig(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(savedConfig())) as Record<string, unknown>;
  }

  beforeEach(() => {
    em = {
      findOne: jest.fn((_cls: unknown, options: unknown) => triggers.findOne(options) as Promise<Trigger | null>),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn((_cls: unknown, data: unknown) => Promise.resolve({ ...slackRow(), ...(data as Partial<Trigger>) })),
      softDelete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    triggers = {
      findOne: jest.fn().mockResolvedValue(slackRow()),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn((row: unknown) => Promise.resolve(row as Trigger)),
    };
    flowsRead = { findOne: jest.fn().mockResolvedValue({ flowId: FLOW_ID, organizationId: ORG_ID }) };

    service = new TriggerCrudService(
      triggers as unknown as Repository<Trigger>,
      { findOne: jest.fn().mockResolvedValue(null), find: jest.fn().mockResolvedValue([]) } as unknown as Repository<Trigger>,
      flowsRead as unknown as Repository<Flow>,
      {
        transactionWithNewSecrets: fakeTransactionWithNewSecrets(
          (work) => work(em),
          () => Promise.resolve({ secretRefId: 'new-ref-1' }),
        ),
        softDelete: jest.fn().mockResolvedValue({ hardDeleted: false }),
      } as unknown as SecretRefService,
      { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2,
      { transaction: jest.fn((cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)) } as unknown as DataSource,
      { scheduleTrigger: jest.fn().mockResolvedValue(undefined) } as unknown as TriggerPollScheduler,
    );
  });

  describe('update()', () => {
    it('preserves every stored field an eventTypes-only PATCH did not mention', async () => {
      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, asPatchDto({ config: { eventTypes: ['message'] } }), ACTOR_ID);

      const cfg = persistedConfig();
      // The signature slice. MED-4's reconcile heals these on the NEXT flow
      // save, so losing them here is a window, not a permanent loss — but the
      // window is every delivery until that save, during which the ingress
      // reads an undefined strategy.
      expect(cfg.signatureStrategy).toBe(SignatureStrategyENUM.HMAC_SHA256);
      expect(cfg.signatureHeader).toBe('X-Slack-Signature');
      expect(cfg.timestampHeader).toBe('X-Slack-Request-Timestamp');
      expect(cfg.replayWindowSeconds).toBe(300);
      expect(cfg.vendor).toBe('slack');

      // These MED-4 deliberately never touches (`CONNECTOR_MANAGED_SIGNATURE_KEYS`
      // omits them), so a wipe here is PERMANENT. `signingSecretSupplied: true`
      // is the flag that says the operator's real Slack signing secret is in
      // Vault; dropping it makes a working trigger read "awaiting vendor
      // secret" forever, which the ingress fails closed on.
      expect(cfg.maxBodyBytes).toBe(2_097_152);
      expect(cfg.captureBody).toBe(true);
      expect(cfg.secretProvenance).toBe(SecretProvenanceENUM.VENDOR_MINTED);
      expect(cfg.signingSecretSupplied).toBe(true);
      expect(cfg.componentId).toBe('slack.slack_events_trigger');

      // And the field the client DID send is applied — the negative control
      // that keeps the assertions above from passing on a no-op merge.
      expect(cfg.eventTypes).toEqual(['message']);
    });

    it("clears the user's event filter on a PATCH that never mentions it", async () => {
      // The damage is not confined to eventTypes-only PATCHes: any single-field
      // PATCH wipes the rest. `eventTypes` is the one that matters most —
      // MED-4 refuses to reconcile it precisely because clobbering a filter
      // silently WIDENS it, and a trigger with no filter fires on every event
      // the vendor sends.
      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, asPatchDto({ config: { captureBody: false } }), ACTOR_ID);

      const cfg = persistedConfig();
      expect(cfg.eventTypes).toEqual(['app_mention']);
      expect(cfg.captureBody).toBe(false);
    });

    it('treats an explicit null as an intentional clear, distinct from an omitted field', async () => {
      // `timestampHeader` is the one config field typed `string | null`, and
      // null is MEANINGFUL there — it disables the replay-timestamp check.
      // Stripping undefined must not also strip null, or a client would lose
      // the ability to express "turn this off" through the API.
      //
      // A GENERIC row, because the signature slice of a connector row is owned
      // by the override table (see the next test).
      triggers.findOne.mockResolvedValue(genericRow());

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, asPatchDto({ config: { timestampHeader: null } }), ACTOR_ID);

      const cfg = savedConfig();
      expect(cfg).toHaveProperty('timestampHeader', null);
      // …and the sibling the client omitted is still the stored value, not the
      // platform default it would fall back to on a full re-derive.
      expect(cfg.signatureHeader).toBe('X-Kf-Signature');
      expect(cfg.maxBodyBytes).toBe(4_194_304);
    });

    it('still refuses an explicit null for a connector-managed signature field', async () => {
      // The negative control for the strip: dropping undefined keys must not
      // also make an explicitly-null managed field read as "not supplied" and
      // slip past MED-2's guard. null is supplied; undefined is not.
      await expect(service.update(ORG_ID, FLOW_ID, TRIGGER_ID, asPatchDto({ config: { timestampHeader: null } }), ACTOR_ID)).rejects.toThrow(/cannot be set per-trigger/);
    });
  });

  describe('non-WEBHOOK kinds', () => {
    /**
     * A POLLING connector trigger as `TriggerSyncService` provisions it.
     *
     * `vendor` + `componentName` are the pair `TriggerPollSchedulerService`
     * reads on every tick to find the poll function; `componentName` is NOT a
     * declared `WebhookTriggerConfigDTO` property, so the class-field mechanism
     * never materialised it as undefined and it always survived. `vendor` IS
     * declared, so a partial PATCH wiped exactly half of the pair and the
     * scheduler then skipped the trigger with "missing vendor or
     * componentName" on every fire — silently, forever.
     */
    function pollingRow(): Trigger {
      return {
        ...slackRow(),
        kind: TriggerKindENUM.POLLING,
        config: {
          vendor: 'hubspot',
          componentName: 'hubspot_poll_contacts',
          intervalSeconds: 300,
          eventTypes: ['contact.created'],
        },
      };
    }

    it('preserves a POLLING row’s vendor when the PATCH never mentions it', async () => {
      // The merge is kind-agnostic — `update()` skips only SCHEDULE — so the
      // wipe reached POLLING and STREAMING rows too. Those rows are the ones
      // where the loss has no healer: MED-4's reconcile runs off the webhook
      // override table, which knows nothing about a poll config.
      triggers.findOne.mockResolvedValue(pollingRow());

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, asPatchDto({ config: { eventTypes: ['contact.updated'] } }), ACTOR_ID);

      const cfg = persistedConfig();
      expect(cfg.vendor).toBe('hubspot');
      expect(cfg.componentName).toBe('hubspot_poll_contacts');
      expect(cfg.intervalSeconds).toBe(300);
      expect(cfg.eventTypes).toEqual(['contact.updated']);
    });

    it('preserves a STREAMING row’s vendor the same way', async () => {
      // `TriggerStreamRuntimeService.startSession` reads the same pair and
      // bails identically, so the two kinds share one failure mode.
      triggers.findOne.mockResolvedValue({
        ...pollingRow(),
        kind: TriggerKindENUM.STREAMING,
        config: { vendor: 'slack', componentName: 'slack_socket_stream', maxBodyBytes: 8_388_608 } as unknown as Record<string, unknown>,
      });

      await service.update(ORG_ID, FLOW_ID, TRIGGER_ID, asPatchDto({ config: { captureBody: true } }), ACTOR_ID);

      const cfg = persistedConfig();
      expect(cfg.vendor).toBe('slack');
      expect(cfg.componentName).toBe('slack_socket_stream');
      expect(cfg.maxBodyBytes).toBe(8_388_608);
      expect(cfg.captureBody).toBe(true);
    });
  });

  describe('create()', () => {
    it('keeps the platform defaults for fields a partial config did not set', async () => {
      // Same merge, same bug, one method earlier: `{...DEFAULT, ...dto.config}`
      // lets the DTO's undefined own keys overwrite DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      // so a trigger created through the REST API stores no strategy at all.
      triggers.findOne.mockResolvedValue(null);

      await service.create(ORG_ID, FLOW_ID, asCreateDto({ kind: TriggerKindENUM.WEBHOOK, vertexId: 'v9', config: { captureBody: true } }), ACTOR_ID);

      const cfg = persistedConfig();
      expect(cfg.signatureStrategy).toBe(DEFAULT_WEBHOOK_TRIGGER_CONFIG.signatureStrategy);
      expect(cfg.signatureHeader).toBe(DEFAULT_WEBHOOK_TRIGGER_CONFIG.signatureHeader);
      expect(cfg.replayWindowSeconds).toBe(DEFAULT_WEBHOOK_TRIGGER_CONFIG.replayWindowSeconds);
      expect(cfg.maxBodyBytes).toBe(DEFAULT_WEBHOOK_TRIGGER_CONFIG.maxBodyBytes);
      expect(cfg.vendor).toBe(DEFAULT_WEBHOOK_TRIGGER_CONFIG.vendor);
      expect(cfg.captureBody).toBe(true);
    });
  });
});
