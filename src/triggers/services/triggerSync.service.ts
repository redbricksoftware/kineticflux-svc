import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { COMPONENT_NODE_TYPE, type ComponentNodeData, DEFAULT_WEBHOOK_TRIGGER_CONFIG, type FlowGraph, Organization, SignatureStrategyENUM, Trigger, TriggerKindENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TriggerCrudService } from './triggerCrud.service.js';

const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';
const MANUAL_TRIGGER_COMPONENT_ID = 'generic.manual_trigger';
const SCHEDULE_TRIGGER_COMPONENT_ID = 'generic.schedule_trigger';

/**
 * Component IDs for connector-specific webhook triggers that require a Trigger
 * row with a server-side signingSecretRefId. Derived from the component
 * manifests (single source of truth): every trigger that declares
 * `webhookSignature: true`, minus the generic webhook trigger (which uses the
 * separate `requireSignature` toggle path). A stale runner pin would empty this
 * set and silently stop provisioning connector secrets — guarded by a unit test.
 * Spec: 2026-06-28-connector-webhook-signing-secret-reveal-design.md
 */
export const CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS: ReadonlySet<string> = new Set(
  ALL_MANIFESTS
    .filter((m) => m.webhookSignature === true && m.componentId !== WEBHOOK_TRIGGER_COMPONENT_ID)
    .map((m) => m.componentId),
);

/**
 * Derive the auth-related slice of WebhookTriggerConfig from the canvas
 * `requireSignature` toggle. The toggle is the only UI surface; header
 * names + replay flags are implied by the mode. Future spec may expose
 * a richer Advanced section.
 */
function configFromToggle(requireSignature: boolean): Pick<WebhookTriggerConfig, 'signatureStrategy' | 'signatureHeader' | 'timestampHeader'> {
  if (requireSignature) {
    return {
      signatureStrategy: SignatureStrategyENUM.HMAC_SHA256,
      signatureHeader: 'X-Kf-Signature',
      // W10: set the timestamp header so HMAC triggers get replay-window
      // protection.  When present, HmacSha256Strategy includes the timestamp
      // value in the signed payload and rejects requests whose timestamp is
      // outside the configured replayWindowSeconds window.
      timestampHeader: 'X-Kf-Timestamp',
    };
  }
  return {
    signatureStrategy: SignatureStrategyENUM.API_KEY,
    signatureHeader: 'X-Api-Key',
    timestampHeader: null,
  };
}

/**
 * Synchronizes Trigger rows with the webhook vertices in a flow graph.
 * Called from FlowService.update inside its transaction. Idempotent.
 *
 * On every call:
 *   - New webhook vertices get a fresh Trigger row + Vault-backed SecretRef.
 *     The plaintext is returned to the caller for one-time reveal.
 *   - Orphan rows (existed before but vertex no longer in graph) are
 *     soft-deleted by flipping enabled=false. The Vault SecretRef is NOT
 *     touched here; only an explicit rotate destroys old secrets.
 *   - Existing rows for vertices still present are left untouched.
 */
@Injectable()
export class TriggerSyncService {
  private readonly logger = new Logger(TriggerSyncService.name);

  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    private readonly crud: TriggerCrudService,
    private readonly events: KFEventEmitterV2,
  ) {}

  async rebuildForFlow(em: EntityManager, organizationId: string, flowId: string, graph: FlowGraph, actorUserId: string): Promise<{ vertexId: string; signingSecret?: string; pollingSecret?: string }[]> {
    const webhookVertices = this.extractWebhookVertices(graph);
    const manualVertexIds = this.extractManualVertexIds(graph);
    const connectorWebhookVertices = this.extractConnectorWebhookVertices(graph);

    const existingRows = await em.find(Trigger, {
      where: { organizationId, flowId },
    });
    const existingByVertex = new Map(existingRows.map((r) => [r.vertexId, r]));

    const result: { vertexId: string; signingSecret?: string; pollingSecret?: string }[] = [];

    // For each generic webhook vertex: insert a new row if missing, or reconcile the
    // existing row's auth-config slice with the canvas toggle.
    for (const { vertexId, requireSignature } of webhookVertices) {
      const desired = configFromToggle(requireSignature);
      const existing = existingByVertex.get(vertexId);

      if (!existing) {
        const initialConfig: WebhookTriggerConfig = { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, ...desired };
        const { signingSecret, pollingSecret } = await this.crud.createForVertex(em, organizationId, flowId, vertexId, actorUserId, initialConfig);
        const entry: { vertexId: string; signingSecret?: string; pollingSecret?: string } = { vertexId };
        if (signingSecret) entry.signingSecret = signingSecret;
        if (pollingSecret) entry.pollingSecret = pollingSecret;
        result.push(entry);
        continue;
      }

      const currentCfg = (existing.config as unknown as WebhookTriggerConfig | null) ?? DEFAULT_WEBHOOK_TRIGGER_CONFIG;
      if (currentCfg.signatureStrategy !== desired.signatureStrategy || currentCfg.signatureHeader !== desired.signatureHeader || currentCfg.timestampHeader !== desired.timestampHeader) {
        existing.config = { ...currentCfg, ...desired };
        await em.save(Trigger, existing);
      }
    }

    // For each connector-specific webhook trigger (e.g. Slack Events):
    // Insert a new Trigger row if missing. Connector triggers are always
    // signature-required. The signingSecretRefId is set by createForVertex.
    // The trigger config carries connector-specific fields (e.g. eventTypes).
    for (const { vertexId, componentId, extraConfig } of connectorWebhookVertices) {
      const existing = existingByVertex.get(vertexId);
      if (!existing) {
        // Always use HMAC_SHA256 strategy for connector webhook triggers.
        const initialConfig: WebhookTriggerConfig = {
          ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
          ...configFromToggle(true), // requireSignature=true
          // Merge connector-specific config fields (e.g. eventTypes).
          ...extraConfig,
          // Tag the trigger with the originating componentId so ingress
          // controllers can distinguish connector triggers from generic ones.
          componentId,
        };
        const { signingSecret, pollingSecret } = await this.crud.createForVertex(em, organizationId, flowId, vertexId, actorUserId, initialConfig);
        const entry: { vertexId: string; signingSecret?: string; pollingSecret?: string } = { vertexId };
        if (signingSecret) entry.signingSecret = signingSecret;
        if (pollingSecret) entry.pollingSecret = pollingSecret;
        result.push(entry);
      }
      // Existing connector trigger rows are left intact (no auto-reconcile of
      // eventTypes — those are changed via a dedicated update path).
    }

    // For each generic schedule_trigger vertex: insert a new row if missing, or
    // reconcile the existing row's config + recompute nextFireAt when cron/timezone changed.
    // A malformed config is logged and skipped — a bad schedule must never abort the flow save.
    const scheduleVertices = this.extractScheduleVertices(graph);
    let scheduleFloor = 900;
    if (scheduleVertices.length) {
      const org = await em.getRepository(Organization).findOne({ where: { organizationId } });
      scheduleFloor = org?.runsMinScheduleIntervalSeconds ?? 900;
    }
    for (const { vertexId, rawConfig } of scheduleVertices) {
      try {
        const { config, nextFireAt } = this.crud.compileAndSeedSchedule(rawConfig, scheduleFloor);
        const existing = existingByVertex.get(vertexId);
        if (existing) {
          const prev = existing.config as unknown as { cron?: string; timezone?: string };
          const cronChanged = prev?.cron !== config.cron || prev?.timezone !== config.timezone;
          existing.config = config as unknown as Record<string, unknown>;
          if (cronChanged || existing.nextFireAt == null) existing.nextFireAt = nextFireAt;
          await em.save(Trigger, existing);
        } else {
          await this.crud.createScheduleForVertex(em, organizationId, flowId, vertexId, actorUserId, config, nextFireAt);
        }
      } catch (err) {
        this.logger.warn(`Skipping malformed schedule trigger on vertex ${vertexId}: ${(err as Error).message}`);
        // do NOT rethrow — a bad schedule config must not abort the flow save; leave any existing row intact
      }
    }

    // Soft-delete rows whose vertex is gone from the graph.
    // W14: emit `trigger.disabled` so listeners (audit, metrics) can react to
    // orphan teardowns triggered by graph edits, not just flow deletes.
    const presentVertexIds = new Set([...webhookVertices.map((v) => v.vertexId), ...manualVertexIds, ...connectorWebhookVertices.map((v) => v.vertexId), ...scheduleVertices.map((v) => v.vertexId)]);
    for (const row of existingRows) {
      if (presentVertexIds.has(row.vertexId)) continue;
      if (row.enabled) {
        row.enabled = false;
        await em.save(Trigger, row);

        // Fire-and-forget: a failed event must not roll back the graph save.
        // The enabled=false is the durable state; the event is best-effort
        // observability for downstream consumers.
        this.events
          .sendMessage('trigger.disabled', {
            triggerId: row.triggerId,
            flowId: row.flowId,
            organizationId: row.organizationId,
            reason: 'vertex_removed',
            kind: row.kind ?? TriggerKindENUM.WEBHOOK,
          })
          .catch((err: unknown) => {
            this.logger.warn('trigger.disabled emit failed (vertex_removed)', {
              trigger_id: row.triggerId,
              flow_id: row.flowId,
              org_id: row.organizationId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
    }

    return result;
  }

  private extractManualVertexIds(graph: FlowGraph): string[] {
    const ids: string[] = [];
    for (const node of graph.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const data = node.data as ComponentNodeData;
      if (data?.componentId === MANUAL_TRIGGER_COMPONENT_ID) {
        ids.push(node.id);
      }
    }
    return ids;
  }

  private extractWebhookVertices(graph: FlowGraph): Array<{ vertexId: string; requireSignature: boolean }> {
    const vertices: Array<{ vertexId: string; requireSignature: boolean }> = [];
    for (const node of graph.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const data = node.data as ComponentNodeData;
      if (data?.componentId !== WEBHOOK_TRIGGER_COMPONENT_ID) continue;
      const raw = (data as Record<string, unknown>).requireSignature;
      vertices.push({ vertexId: node.id, requireSignature: raw === true });
    }
    return vertices;
  }

  /**
   * Extract schedule trigger vertices from the graph, normalizing the FLAT node.data
   * fields (frequency, interval, atTime, daysOfWeek, dayOfMonth, timezone,
   * overlapPolicy, priorityTier, mode, cron) into the NESTED rawConfig shape that
   * compileAndSeedSchedule expects: { mode, spec: { frequency, ... }, timezone, ... }.
   * Without this normalization, structured schedules throw SCHEDULE_CONFIG_INVALID.
   */
  private extractScheduleVertices(graph: FlowGraph): Array<{ vertexId: string; rawConfig: Record<string, unknown> }> {
    const out: Array<{ vertexId: string; rawConfig: Record<string, unknown> }> = [];
    for (const node of graph.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const data = (node.data ?? {}) as Record<string, unknown>;
      if (data['componentId'] !== SCHEDULE_TRIGGER_COMPONENT_ID) continue;
      const mode = data['mode'] === 'cron' ? 'cron' : 'structured';
      const rawConfig: Record<string, unknown> =
        mode === 'cron'
          ? {
              mode,
              cron: data['cron'],
              timezone: data['timezone'],
              overlapPolicy: data['overlapPolicy'],
              priorityTier: data['priorityTier'],
            }
          : {
              mode,
              spec: {
                frequency: data['frequency'],
                interval: data['interval'],
                atTime: data['atTime'],
                daysOfWeek: data['daysOfWeek'],
                dayOfMonth: data['dayOfMonth'],
              },
              timezone: data['timezone'],
              overlapPolicy: data['overlapPolicy'],
              priorityTier: data['priorityTier'],
            };
      out.push({ vertexId: node.id, rawConfig });
    }
    return out;
  }

  /**
   * Extract connector-specific webhook trigger vertices (e.g. slack.slack_events_trigger).
   * These vertices always require HMAC signature verification and carry optional
   * connector-specific config fields.
   */
  private extractConnectorWebhookVertices(graph: FlowGraph): Array<{
    vertexId: string;
    componentId: string;
    extraConfig: Record<string, unknown>;
  }> {
    const vertices: Array<{ vertexId: string; componentId: string; extraConfig: Record<string, unknown> }> = [];
    for (const node of graph.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const data = node.data as ComponentNodeData;
      const componentId = data?.componentId;
      if (!componentId || !CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS.has(componentId)) continue;

      // Extract connector-specific config from node data.
      // For slack.slack_events_trigger, eventTypes is an optional filter array.
      const raw = data as Record<string, unknown>;
      const extraConfig: Record<string, unknown> = {};

      if (componentId === 'slack.slack_events_trigger') {
        // eventTypes: string[] — canvas filter. Defaults to [] (all events).
        const eventTypes = Array.isArray(raw['eventTypes']) ? raw['eventTypes'] : [];
        extraConfig['eventTypes'] = eventTypes;
      }

      if (componentId === 'adp.adp_trigger') {
        // ADP uses its own signature strategy (Bearer-token OR HMAC over the
        // shared secret) and the ADP-specific signature header. Override the
        // HMAC_SHA256 default that configFromToggle(true) would otherwise apply.
        // timestampHeader is null in v1 (ADP's public docs don't carry a standard
        // timestamp header; replay protection via the 5-min replayWindowSeconds
        // applies if ADP ever starts sending one).
        extraConfig['signatureStrategy'] = SignatureStrategyENUM.ADP_SHARED_SECRET;
        extraConfig['signatureHeader'] = 'X-Adp-Signature';
        extraConfig['timestampHeader'] = null;
        extraConfig['vendor'] = 'adp';
        // eventTypes: string[] — canvas filter. Defaults to [] (all events).
        const eventTypes = Array.isArray(raw['eventTypes']) ? raw['eventTypes'] : [];
        extraConfig['eventTypes'] = eventTypes;
      }

      vertices.push({ vertexId: node.id, componentId, extraConfig });
    }
    return vertices;
  }
}
