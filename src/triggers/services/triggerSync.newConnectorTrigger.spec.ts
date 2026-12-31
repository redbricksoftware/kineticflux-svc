import { jest as jestEsm } from '@jest/globals';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, SignatureStrategyENUM, Trigger, TriggerKindENUM, type FlowGraph, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import type { EntityManager, Repository } from 'typeorm';
import type { TriggerCrudService } from './triggerCrud.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { NewSecrets } from '../../secretRefs/services/secretRef.service.js';
import { fakeNewSecrets } from '../../../test/helpers/newSecrets.js';

/**
 * Zero-edit extensibility, proven end to end through the real `rebuildForFlow`.
 *
 * `extractConnectorWebhookVertices` used to carry a hand-written arm per vendor,
 * which meant every new webhook trigger was an edit to one shared file — 15
 * parallel trigger agents contending on ~40 lines. It is now derived from
 * `ALL_MANIFESTS`.
 *
 * Asserting that with the vendors that happen to carry `webhookSignature` today
 * would be circular: they are exactly the vendors the old arms named. So this
 * suite MOCKS the manifest module with a trigger that does not exist in any
 * repo, and drives the untouched service with it. Passing means a future
 * trigger provisions correctly with no svc change at all.
 *
 * It also pins the flip side: a manifest WITHOUT `webhookSignature` is ignored —
 * the GitHub/Zendesk defect, asserted rather than described.
 */

const FABRICATED_MANIFESTS = [
  { componentId: 'generic.webhook_trigger', vendor: 'generic', webhookSignature: true },
  { componentId: 'acmecorp.acme_events_trigger', vendor: 'acmecorp', webhookSignature: true },
  { componentId: 'acmecorp.acme_unflagged_trigger', vendor: 'acmecorp' },
  { componentId: 'acmecorp.acme_do_thing', vendor: 'acmecorp' },
];

jestEsm.unstable_mockModule('../../catalog/catalog.js', () => ({
  ALL_MANIFESTS: FABRICATED_MANIFESTS,
  CATALOG_MANIFESTS: FABRICATED_MANIFESTS,
  CATALOG_CREDENTIAL_SCHEMAS: new Map(),
  CATALOG_LOAD_OPTIONS_BY_COMPONENT_ID: new Map(),
}));

const { TriggerSyncService } = await import('./triggerSync.service.js');
const { CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS } = await import('./connectorWebhookTriggers.js');

const ORG_A = '11111111-1111-1111-1111-111111111111';
const FLOW_ID = '33333333-3333-3333-3333-333333333333';
const ACTOR_ID = '44444444-4444-4444-4444-444444444444';

function graphWith(nodes: Array<{ id: string; componentId: string; extraData?: Record<string, unknown> }>): FlowGraph {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: 'component',
      position: { x: 0, y: 0 },
      data: { componentId: n.componentId, ...(n.extraData ?? {}) },
    })),
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

// Mirrors TriggerCrudService.CreateForVertexResult. Declared locally (not
// imported) because this suite mocks the manifest module and must not pull the
// real service module graph in; `events` is part of the contract since 2-2.
type CreateForVertexResult = { row: Trigger; signingSecret: string | null; pollingSecret: string | null; events: { via: 'send' | 'emit'; name: string; payload: unknown }[] };

const secrets: NewSecrets = fakeNewSecrets(() => Promise.reject(new Error('createForVertex is a mock here')));

describe('TriggerSyncService — a webhook trigger that does not exist yet', () => {
  let sync: InstanceType<typeof TriggerSyncService>;
  let createForVertex: jest.Mock<Promise<CreateForVertexResult>, [EntityManager, NewSecrets, string, string, string, string, WebhookTriggerConfig]>;
  let em: EntityManager;
  let existingRows: Trigger[];

  beforeEach(() => {
    existingRows = [];

    createForVertex = jest.fn((_em, _secrets, _org, _flow, vertexId, _actor, config) => {
      const row = {
        triggerId: `tr-${vertexId}`,
        organizationId: ORG_A,
        flowId: FLOW_ID,
        vertexId,
        kind: TriggerKindENUM.WEBHOOK,
        name: null,
        enabled: true,
        config: (config ?? DEFAULT_WEBHOOK_TRIGGER_CONFIG) as unknown as Record<string, unknown>,
        signingSecretRefId: `sref-${vertexId}`,
      } as unknown as Trigger;
      existingRows.push(row);
      return Promise.resolve({
        row,
        signingSecret: 'a'.repeat(64),
        pollingSecret: 'b'.repeat(64),
        events: [{ via: 'send' as const, name: 'trigger.created', payload: { triggerId: row.triggerId, organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID } }],
      });
    });

    em = {
      find: jest.fn(() => Promise.resolve(existingRows.slice())),
      save: jest.fn((_cls: unknown, row: Trigger) => Promise.resolve(row)),
    } as unknown as EntityManager;

    sync = new TriggerSyncService({} as unknown as Repository<Trigger>, { createForVertex, secretsForVertex: () => ({}) } as unknown as TriggerCrudService, { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2);
  });

  it('the fabricated manifest reaches the derived id set (guards the module mock itself)', () => {
    // Negative control for the whole suite: if unstable_mockModule silently
    // failed, this set would be the real one and the assertions below would be
    // testing Slack/ADP again rather than a trigger nobody has written.
    expect(CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS.has('acmecorp.acme_events_trigger')).toBe(true);
    expect(CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS.has('slack.slack_events_trigger')).toBe(false);
  });

  it('provisions a Trigger row + signing secret with zero svc code changes', async () => {
    const { secrets: res } = await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graphWith([{ id: 'acme1', componentId: 'acmecorp.acme_events_trigger' }]), ACTOR_ID);

    expect(res).toHaveLength(1);
    expect(res[0].vertexId).toBe('acme1');
    expect(res[0].signingSecret).toMatch(/^[0-9a-f]{64}$/);

    const config = createForVertex.mock.calls[0][6] as unknown as Record<string, unknown>;
    expect(config).toEqual({
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Kf-Signature',
      timestampHeader: 'X-Kf-Timestamp',
      vendor: 'acmecorp',
      eventTypes: [],
      componentId: 'acmecorp.acme_events_trigger',
    });
  });

  it('carries the canvas event filter through, in either config shape', async () => {
    await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graphWith([{ id: 'acme1', componentId: 'acmecorp.acme_events_trigger', extraData: { eventTypes: ['thing.created'], eventType: 'thing.created' } }]), ACTOR_ID);

    const config = createForVertex.mock.calls[0][6] as unknown as Record<string, unknown>;
    expect(config['eventTypes']).toEqual(['thing.created']);
    expect(config['eventType']).toBe('thing.created');
  });

  it('ignores a trigger whose manifest omits webhookSignature (the GitHub/Zendesk defect)', async () => {
    const { secrets: res } = await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graphWith([{ id: 'acme2', componentId: 'acmecorp.acme_unflagged_trigger' }]), ACTOR_ID);

    expect(res).toEqual([]);
    expect(createForVertex).not.toHaveBeenCalled();
  });

  it('ignores ordinary action components from the same vendor', async () => {
    const { secrets: res } = await sync.rebuildForFlow(em, secrets, ORG_A, FLOW_ID, graphWith([{ id: 'acme3', componentId: 'acmecorp.acme_do_thing' }]), ACTOR_ID);

    expect(res).toEqual([]);
    expect(createForVertex).not.toHaveBeenCalled();
  });
});
