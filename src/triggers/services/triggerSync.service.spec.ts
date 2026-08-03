import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, SignatureStrategyENUM, Trigger, TriggerKindENUM, type FlowGraph, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { EntityManager, Repository } from 'typeorm';
import { TriggerCrudService } from './triggerCrud.service.js';
import { TriggerSyncService } from './triggerSync.service.js';
import { CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS } from './triggerSync.service.js';

const ORG_A = '11111111-1111-1111-1111-111111111111';
const FLOW_ID = '33333333-3333-3333-3333-333333333333';
const ACTOR_ID = '44444444-4444-4444-4444-444444444444';

function graphWith(nodes: Array<{ id: string; componentId: string; requireSignature?: boolean; extraData?: Record<string, unknown> }>): FlowGraph {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: 'component',
      position: { x: 0, y: 0 },
      data: { componentId: n.componentId, ...(n.requireSignature !== undefined ? { requireSignature: n.requireSignature } : {}), ...(n.extraData ?? {}) },
    })),
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function makeRow(overrides: Partial<Trigger>): Trigger {
  return {
    triggerId: 'tr-' + (overrides.vertexId ?? 'x'),
    organizationId: ORG_A,
    flowId: FLOW_ID,
    vertexId: overrides.vertexId ?? 'v1',
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG } as unknown as Record<string, unknown>,
    signingSecretRefId: 'sref-' + (overrides.vertexId ?? 'x'),
    ...overrides,
  } as unknown as Trigger;
}

type CreateForVertexResult = { row: Trigger; signingSecret: string | null; pollingSecret: string | null };

// Plain mock bags so unbound-method does not fire; cast to the real types at the
// constructor / call boundary only.
interface CrudMock {
  createForVertex: jest.Mock<Promise<CreateForVertexResult>, [EntityManager, string, string, string, string, WebhookTriggerConfig?]>;
}
interface EmMock {
  find: jest.Mock<Promise<Trigger[]>, [unknown, { where: { organizationId: string; flowId: string } }]>;
  save: jest.Mock<Promise<Trigger>, [unknown, Trigger]>;
}

describe('TriggerSyncService', () => {
  let sync: TriggerSyncService;
  let crud: CrudMock;
  let emMock: EmMock;
  let em: EntityManager;
  let existingRows: Trigger[];
  let savedRows: Trigger[];
  let eventsMock: { sendMessage: jest.Mock };

  function newPlaintext(): string {
    return Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  }

  beforeEach(() => {
    existingRows = [];
    savedRows = [];

    // crud.createForVertex inserts a row and returns signing+polling plaintexts.
    crud = {
      createForVertex: jest.fn((_em, _org, _flow, vertexId, _actor, config) => {
        const signingSecret = newPlaintext();
        const pollingSecret = newPlaintext();
        const row = makeRow({
          vertexId,
          config: (config ?? DEFAULT_WEBHOOK_TRIGGER_CONFIG) as unknown as Record<string, unknown>,
        });
        existingRows.push(row);
        return Promise.resolve({ row, signingSecret, pollingSecret });
      }),
    };

    emMock = {
      find: jest.fn((_cls: unknown, _opts: { where: { organizationId: string; flowId: string } }) => Promise.resolve(existingRows.slice())),
      save: jest.fn((_cls: unknown, row: Trigger) => {
        savedRows.push(row);
        // mutate the existingRows in-place to reflect save
        const idx = existingRows.findIndex((r) => r.vertexId === row.vertexId);
        if (idx >= 0) existingRows[idx] = row;
        return Promise.resolve(row);
      }),
    };
    em = emMock as unknown as EntityManager;

    eventsMock = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    sync = new TriggerSyncService({} as unknown as Repository<Trigger>, crud as unknown as TriggerCrudService, eventsMock as unknown as import('../../shared/events/kfEventEmitterV2.service.js').KFEventEmitterV2);
  });

  it('returns empty array for graph with no webhook vertices', async () => {
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);
    expect(res).toEqual([]);
    expect(crud.createForVertex).not.toHaveBeenCalled();
  });

  it('inserts a Trigger row for each new webhook vertex and returns plaintext', async () => {
    const graph = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]);
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
    expect(res).toHaveLength(1);
    expect(res[0].vertexId).toBe('v1');
    expect(res[0].signingSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'v1', ACTOR_ID, expect.objectContaining({ signatureStrategy: SignatureStrategyENUM.API_KEY, signatureHeader: 'X-Api-Key' }));
  });

  it('is idempotent for unchanged graphs', async () => {
    const graph = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]);
    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
    const second = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
    expect(second).toEqual([]);
    expect(crud.createForVertex).toHaveBeenCalledTimes(1);
  });

  it('soft-deletes orphan rows when their vertex disappears from the graph', async () => {
    const graph1 = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]);
    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph1, ACTOR_ID);
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);
    expect(res).toEqual([]);
    expect(emMock.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'v1', enabled: false }));
  });

  it('handles vertex rename as soft-delete-old + insert-new', async () => {
    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]), ACTOR_ID);
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v2', componentId: 'generic.webhook_trigger' }]), ACTOR_ID);
    expect(res).toHaveLength(1);
    expect(res[0].vertexId).toBe('v2');
    // v1 soft-deleted
    expect(emMock.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'v1', enabled: false }));
    // v2 inserted via crud
    expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'v2', ACTOR_ID, expect.objectContaining({ signatureStrategy: SignatureStrategyENUM.API_KEY }));
  });

  it('handles mixed: new + existing + orphan in one call', async () => {
    await sync.rebuildForFlow(
      em,
      ORG_A,
      FLOW_ID,
      graphWith([
        { id: 'a', componentId: 'generic.webhook_trigger' },
        { id: 'b', componentId: 'generic.webhook_trigger' },
      ]),
      ACTOR_ID,
    );

    crud.createForVertex.mockClear();
    emMock.save.mockClear();

    const res = await sync.rebuildForFlow(
      em,
      ORG_A,
      FLOW_ID,
      graphWith([
        { id: 'a', componentId: 'generic.webhook_trigger' },
        { id: 'c', componentId: 'generic.webhook_trigger' },
      ]),
      ACTOR_ID,
    );

    expect(res).toHaveLength(1);
    expect(res[0].vertexId).toBe('c');
    // a was kept (no new insert, no save)
    expect(crud.createForVertex).not.toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'a', ACTOR_ID, expect.anything());
    // c was inserted
    expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'c', ACTOR_ID, expect.objectContaining({ signatureStrategy: SignatureStrategyENUM.API_KEY }));
    // b was soft-deleted
    expect(emMock.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'b', enabled: false }));
  });

  it('does not touch other orgs rows', async () => {
    // Pre-populate existing rows for org B (different org). EM.find is filtered
    // by where: { organizationId, flowId } which is the contract the service
    // relies on; we simulate the filter ourselves.
    const orgBRow = makeRow({ vertexId: 'orgBV1', organizationId: '22222222-2222-2222-2222-222222222222' });
    existingRows.push(orgBRow);

    emMock.find = jest.fn((_cls, opts: { where: { organizationId: string; flowId: string } }) => {
      return Promise.resolve(existingRows.filter((r) => r.organizationId === opts.where.organizationId && r.flowId === opts.where.flowId));
    });

    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);
    // org B row not touched
    expect(emMock.save).not.toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'orgBV1' }));
  });

  it('ignores non-webhook vertices', async () => {
    const res = await sync.rebuildForFlow(
      em,
      ORG_A,
      FLOW_ID,
      graphWith([
        { id: 'v1', componentId: 'generic.http_request' },
        { id: 'v2', componentId: 'openai.llm' },
      ]),
      ACTOR_ID,
    );
    expect(res).toEqual([]);
    expect(crud.createForVertex).not.toHaveBeenCalled();
  });

  it('propagates errors from createForVertex (so wrapping tx can roll back)', async () => {
    crud.createForVertex.mockRejectedValueOnce(new Error('vault down'));
    await expect(sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]), ACTOR_ID)).rejects.toThrow('vault down');
  });

  it('creates a new webhook trigger with HMAC config when requireSignature=true', async () => {
    const graph = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger', requireSignature: true }]);
    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
    expect(crud.createForVertex).toHaveBeenCalledWith(
      em,
      ORG_A,
      FLOW_ID,
      'v1',
      ACTOR_ID,
      expect.objectContaining({
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
        signatureHeader: 'X-Kf-Signature',
        // W10: HMAC triggers get timestampHeader='X-Kf-Timestamp' so the
        // replay-window check is active for canvas-created HMAC triggers.
        timestampHeader: 'X-Kf-Timestamp',
      }),
    );
  });

  it('reconciles an existing HMAC row down to API_KEY when the toggle is off', async () => {
    // Pre-existing HMAC row simulates a trigger created before the API_KEY default.
    existingRows.push(
      makeRow({
        vertexId: 'v1',
        config: {
          ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
          signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
          signatureHeader: 'X-Kf-Signature',
          timestampHeader: 'X-Kf-Timestamp',
        },
      }),
    );
    emMock.save.mockClear();

    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]), ACTOR_ID);

    const saved = emMock.save.mock.calls.find((c) => c[1].vertexId === 'v1')?.[1];
    expect(saved).toBeDefined();
    expect(saved?.config).toMatchObject({
      signatureStrategy: SignatureStrategyENUM.API_KEY,
      signatureHeader: 'X-Api-Key',
      timestampHeader: null,
    });
  });

  it('reconciles an existing API_KEY row up to HMAC when the toggle is flipped on', async () => {
    existingRows.push(makeRow({ vertexId: 'v1' }));
    emMock.save.mockClear();

    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger', requireSignature: true }]), ACTOR_ID);

    const saved = emMock.save.mock.calls.find((c) => c[1].vertexId === 'v1')?.[1];
    expect(saved).toBeDefined();
    expect(saved?.config).toMatchObject({
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Kf-Signature',
    });
  });

  it('leaves an existing row untouched when the toggle matches current config', async () => {
    existingRows.push(makeRow({ vertexId: 'v1' }));
    emMock.save.mockClear();

    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger', requireSignature: false }]), ACTOR_ID);
    expect(emMock.save).not.toHaveBeenCalled();
  });

  it('skips em.save for orphan rows that are already disabled', async () => {
    // Pre-existing row already disabled
    existingRows.push(makeRow({ vertexId: 'old', enabled: false }));
    emMock.save.mockClear();

    await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);
    expect(emMock.save).not.toHaveBeenCalled();
  });

  it('returns both signing and polling secrets for newly created webhook vertices', async () => {
    crud.createForVertex.mockResolvedValueOnce({
      row: makeRow({ vertexId: 'wh1' }),
      signingSecret: 'sig-plaintext-aaa',
      pollingSecret: 'poll-plaintext-bbb',
    });

    const result = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'wh1', componentId: 'generic.webhook_trigger' }]), ACTOR_ID);

    expect(result).toContainEqual({
      vertexId: 'wh1',
      signingSecret: 'sig-plaintext-aaa',
      pollingSecret: 'poll-plaintext-bbb',
    });
  });

  it('skips manual trigger vertices — no DB row created', async () => {
    const graph = graphWith([{ id: 'v1', componentId: 'generic.manual_trigger' }]);
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
    expect(res).toEqual([]);
    expect(crud.createForVertex).not.toHaveBeenCalled();
  });

  it('does not soft-delete manual trigger vertices as orphans', async () => {
    existingRows.push(makeRow({ vertexId: 'v1' }));
    emMock.save.mockClear();

    const graph = graphWith([{ id: 'v2', componentId: 'generic.manual_trigger' }]);
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

    expect(res).toEqual([]);
    expect(crud.createForVertex).not.toHaveBeenCalled();

    expect(emMock.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'v1', enabled: false }));
  });

  it('handles mixed webhook + manual vertices in one graph', async () => {
    const graph = graphWith([
      { id: 'wh1', componentId: 'generic.webhook_trigger' },
      { id: 'man1', componentId: 'generic.manual_trigger' },
    ]);
    const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

    expect(res).toHaveLength(1);
    expect(res[0].vertexId).toBe('wh1');
    expect(crud.createForVertex).toHaveBeenCalledTimes(1);
  });

  // ─── ADP trigger provisioning ─────────────────────────────────────────────

  describe('adp_trigger connector webhook provisioning', () => {
    it('provisions an adp_trigger vertex with ADP_SHARED_SECRET + X-Adp-Signature + signingSecretRefId', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger' }]);
      const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      // Returns a one-time signingSecret for the canvas to display.
      expect(res).toHaveLength(1);
      expect(res[0].vertexId).toBe('adp1');
      expect(res[0].signingSecret).toMatch(/^[0-9a-f]{64}$/);

      // Called with ADP_SHARED_SECRET strategy and the ADP-specific header.
      expect(crud.createForVertex).toHaveBeenCalledWith(
        em,
        ORG_A,
        FLOW_ID,
        'adp1',
        ACTOR_ID,
        expect.objectContaining({
          signatureStrategy: SignatureStrategyENUM.ADP_SHARED_SECRET,
          signatureHeader: 'X-Adp-Signature',
          timestampHeader: null,
          vendor: 'adp',
          componentId: 'adp.adp_trigger',
        }),
      );
    });

    it('preserves eventTypes from node data when provisioning adp_trigger', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger', extraData: { eventTypes: ['New Hire', 'Rehire'] } }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'adp1', ACTOR_ID, expect.objectContaining({ eventTypes: ['New Hire', 'Rehire'] }));
    });

    it('defaults eventTypes to [] when absent from adp_trigger node data', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'adp1', ACTOR_ID, expect.objectContaining({ eventTypes: [] }));
    });

    it('is idempotent for adp_trigger — does not re-provision on second call', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      const second = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(second).toEqual([]);
      expect(crud.createForVertex).toHaveBeenCalledTimes(1);
    });

    it('soft-deletes adp_trigger row when vertex is removed from graph', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);

      expect(emMock.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'adp1', enabled: false }));
    });

    it('does NOT use HMAC_SHA256 strategy for adp_trigger (regression guard)', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      const [, , , , , config] = crud.createForVertex.mock.calls[0] as unknown[];
      expect((config as Record<string, unknown>)['signatureStrategy']).toBe(SignatureStrategyENUM.ADP_SHARED_SECRET);
      expect((config as Record<string, unknown>)['signatureStrategy']).not.toBe(SignatureStrategyENUM.HMAC_SHA256);
    });

    // Exact-shape pin. The per-vendor `if (componentId === 'adp.adp_trigger')`
    // arm was replaced by a manifest-driven derivation; this asserts the config
    // it produces is byte-identical to what that arm produced, key for key.
    it('produces the exact same connector config the hand-written ADP arm did', async () => {
      const graph = graphWith([{ id: 'adp1', componentId: 'adp.adp_trigger', extraData: { eventTypes: ['New Hire'] } }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      const config = crud.createForVertex.mock.calls[0][5] as unknown as Record<string, unknown>;
      expect(config).toEqual({
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        signatureStrategy: SignatureStrategyENUM.ADP_SHARED_SECRET,
        signatureHeader: 'X-Adp-Signature',
        timestampHeader: null,
        vendor: 'adp',
        eventTypes: ['New Hire'],
        componentId: 'adp.adp_trigger',
      });
      // Array-shaped filter only — the single-value key must not appear.
      expect(Object.keys(config)).not.toContain('eventType');
    });

    it('handles adp_trigger alongside a generic webhook in the same graph', async () => {
      const graph = graphWith([
        { id: 'wh1', componentId: 'generic.webhook_trigger' },
        { id: 'adp1', componentId: 'adp.adp_trigger' },
      ]);
      const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(res).toHaveLength(2);
      expect(res.map((r) => r.vertexId).sort()).toEqual(['adp1', 'wh1']);
      // Generic trigger uses API_KEY; ADP uses ADP_SHARED_SECRET.
      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'wh1', ACTOR_ID, expect.objectContaining({ signatureStrategy: SignatureStrategyENUM.API_KEY }));
      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'adp1', ACTOR_ID, expect.objectContaining({ signatureStrategy: SignatureStrategyENUM.ADP_SHARED_SECRET }));
    });
  });

  // ─── Slack trigger provisioning (behaviour pin for the manifest-driven refactor)

  describe('slack_events_trigger connector webhook provisioning', () => {
    it('provisions with the default HMAC scheme — no override entry needed', async () => {
      const graph = graphWith([{ id: 'sl1', componentId: 'slack.slack_events_trigger' }]);
      const res = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(res).toHaveLength(1);
      expect(res[0].vertexId).toBe('sl1');
      expect(res[0].signingSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(crud.createForVertex).toHaveBeenCalledWith(
        em,
        ORG_A,
        FLOW_ID,
        'sl1',
        ACTOR_ID,
        expect.objectContaining({
          signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
          signatureHeader: 'X-Kf-Signature',
          timestampHeader: 'X-Kf-Timestamp',
          componentId: 'slack.slack_events_trigger',
        }),
      );
    });

    it('preserves eventTypes from node data', async () => {
      const graph = graphWith([{ id: 'sl1', componentId: 'slack.slack_events_trigger', extraData: { eventTypes: ['app_mention'] } }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'sl1', ACTOR_ID, expect.objectContaining({ eventTypes: ['app_mention'] }));
    });

    it('defaults eventTypes to [] when absent from node data', async () => {
      const graph = graphWith([{ id: 'sl1', componentId: 'slack.slack_events_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'sl1', ACTOR_ID, expect.objectContaining({ eventTypes: [] }));
    });

    // Exact-shape pin, same as the ADP one above.
    //
    // ONE INTENTIONAL DELTA vs the pre-refactor hand-written arm: `vendor` is now
    // derived from the manifest, so newly-provisioned Slack rows carry
    // `vendor: 'slack'` where they previously inherited `'generic'` from
    // DEFAULT_WEBHOOK_TRIGGER_CONFIG. `WebhookTriggerConfig.vendor` is documented
    // as the vendor tag for exactly this purpose, and its only WEBHOOK-kind
    // consumer is the flow-deleted audit line (triggers/eventControllers/
    // flow-deleted.consumer.ts:107), where 'slack' is the correct attribution and
    // 'generic' suppressed the "manual revoke needed at vendor" operator note.
    // Signature verification, ingress routing and run enqueue never read it.
    // Existing rows are untouched — this arm only runs on row creation.
    it('produces the exact connector config, with vendor now derived from the manifest', async () => {
      const graph = graphWith([{ id: 'sl1', componentId: 'slack.slack_events_trigger', extraData: { eventTypes: ['message'] } }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);

      const config = crud.createForVertex.mock.calls[0][5] as unknown as Record<string, unknown>;
      expect(config).toEqual({
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
        signatureHeader: 'X-Kf-Signature',
        timestampHeader: 'X-Kf-Timestamp',
        vendor: 'slack',
        eventTypes: ['message'],
        componentId: 'slack.slack_events_trigger',
      });
      expect(Object.keys(config)).not.toContain('eventType');
    });

    it('is idempotent and soft-deletes on vertex removal', async () => {
      const graph = graphWith([{ id: 'sl1', componentId: 'slack.slack_events_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      const second = await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      expect(second).toEqual([]);
      expect(crud.createForVertex).toHaveBeenCalledTimes(1);

      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);
      expect(emMock.save).toHaveBeenCalledWith(Trigger, expect.objectContaining({ vertexId: 'sl1', enabled: false }));
    });
  });

  // ─── W14: trigger.disabled event emission on orphan soft-disable ─────────

  describe('trigger.disabled event emission (W14)', () => {
    it('emits trigger.disabled when an orphan row is soft-disabled', async () => {
      const graph1 = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger' }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph1, ACTOR_ID);
      eventsMock.sendMessage.mockClear();

      // Second call with empty graph — orphan 'v1' gets soft-disabled.
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);

      expect(eventsMock.sendMessage).toHaveBeenCalledWith(
        'trigger.disabled',
        expect.objectContaining({
          reason: 'vertex_removed',
          flowId: FLOW_ID,
          organizationId: ORG_A,
        }),
      );
    });

    it('does NOT emit trigger.disabled when the orphan row is already disabled', async () => {
      existingRows.push(makeRow({ vertexId: 'old', enabled: false }));
      eventsMock.sendMessage.mockClear();

      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);

      expect(eventsMock.sendMessage).not.toHaveBeenCalledWith('trigger.disabled', expect.anything());
    });

    it('emits trigger.disabled once per newly-disabled orphan in a batch', async () => {
      const graph = graphWith([
        { id: 'a', componentId: 'generic.webhook_trigger' },
        { id: 'b', componentId: 'generic.webhook_trigger' },
      ]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      eventsMock.sendMessage.mockClear();

      // Remove both vertices.
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([]), ACTOR_ID);

      const disabledEmits = (eventsMock.sendMessage.mock.calls as [string, unknown][]).filter(([name]) => name === 'trigger.disabled');
      expect(disabledEmits).toHaveLength(2);
    });
  });

  // ─── W10: timestampHeader for HMAC triggers ───────────────────────────────

  describe('HMAC configFromToggle timestampHeader (W10)', () => {
    it('sets timestampHeader=X-Kf-Timestamp when requireSignature=true (new provision)', async () => {
      const graph = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger', requireSignature: true }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'v1', ACTOR_ID, expect.objectContaining({ timestampHeader: 'X-Kf-Timestamp' }));
    });

    it('sets timestampHeader=null for API_KEY (requireSignature=false)', async () => {
      const graph = graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger', requireSignature: false }]);
      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graph, ACTOR_ID);
      expect(crud.createForVertex).toHaveBeenCalledWith(em, ORG_A, FLOW_ID, 'v1', ACTOR_ID, expect.objectContaining({ timestampHeader: null }));
    });

    it('reconciles an existing HMAC row: sets timestampHeader=X-Kf-Timestamp when already null', async () => {
      existingRows.push(
        makeRow({
          vertexId: 'v1',
          config: {
            ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
            signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
            signatureHeader: 'X-Kf-Signature',
            timestampHeader: null, // pre-fix row has null
          },
        }),
      );
      emMock.save.mockClear();

      await sync.rebuildForFlow(em, ORG_A, FLOW_ID, graphWith([{ id: 'v1', componentId: 'generic.webhook_trigger', requireSignature: true }]), ACTOR_ID);

      const saved = emMock.save.mock.calls.find((c) => c[1].vertexId === 'v1')?.[1];
      expect(saved).toBeDefined();
      expect(saved?.config).toMatchObject({ timestampHeader: 'X-Kf-Timestamp' });
    });
  });

  // ─── Drift guard: CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS derivation ─────

  describe('CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS derivation', () => {
    it('includes ADP and Slack event triggers (catches stale runner pin)', () => {
      expect(CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS.has('adp.adp_trigger')).toBe(true);
      expect(CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS.has('slack.slack_events_trigger')).toBe(true);
    });
    it('excludes the generic webhook trigger (it uses the requireSignature toggle path)', () => {
      expect(CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS.has('generic.webhook_trigger')).toBe(false);
    });
    it('every member declares webhookSignature in its manifest', () => {
      for (const id of CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS) {
        const m = ALL_MANIFESTS.find((x) => x.componentId === id);
        expect(m?.webhookSignature).toBe(true);
      }
    });
  });
});
