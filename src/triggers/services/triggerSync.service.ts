import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import {
  COMPONENT_NODE_TYPE,
  type ComponentNodeData,
  type CreateSecretRefDTO,
  DEFAULT_WEBHOOK_TRIGGER_CONFIG,
  type FlowGraph,
  Organization,
  SignatureStrategyENUM,
  Trigger,
  TriggerDisabledReasonENUM,
  TriggerKindENUM,
  type WebhookTriggerConfig,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { PendingEmit } from '../../shared/events/pendingEmit.js';
import type { NewSecrets } from '../../secretRefs/services/secretRef.service.js';
import { resumeTrigger, TriggerCrudService } from './triggerCrud.service.js';
import { CONNECTOR_MANAGED_SIGNATURE_KEYS, CONNECTOR_WEBHOOK_TRIGGER_INDEX, buildConnectorWebhookExtraConfig, buildConnectorWebhookSignatureConfig, resolveConnectorManagedValue } from './connectorWebhookTriggers.js';

const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';
const MANUAL_TRIGGER_COMPONENT_ID = 'generic.manual_trigger';
const SCHEDULE_TRIGGER_COMPONENT_ID = 'generic.schedule_trigger';

/**
 * Component IDs for connector-specific webhook triggers that require a Trigger
 * row with a server-side signingSecretRefId.
 *
 * Re-exported from `./connectorWebhookTriggers.js`, which owns the manifest
 * derivation. Kept on this module because it is the established import path.
 */
export { CONNECTOR_WEBHOOK_TRIGGER_COMPONENT_IDS } from './connectorWebhookTriggers.js';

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

/** One vertex's reveal-once plaintexts, returned to the caller of {@link TriggerSyncService.rebuildForFlow}. */
export interface TriggerSecretReveal {
  vertexId: string;
  signingSecret?: string;
  pollingSecret?: string;
}

export interface TriggerReconcile {
  secrets: TriggerSecretReveal[];
  events: PendingEmit[];
  /** Steps whose schedule cannot run. Their rows are as before. */
  /** `zone`: the time zone, if it is that which does not exist. */
  invalidSchedules: Array<{ vertexId: string; message: string; zone?: string }>;
  /** Steps whose trigger a person switched off, or that is off since before reasons were kept. */
  switchedOff: string[];
}

/**
 * The graph to pass to {@link TriggerSyncService.rebuildForFlow} when a draft is
 * saved. A vertex has one Trigger row, and the published version runs on it, so
 * the published step decides about that row until the draft is published. From the
 * draft come only the steps that the published version does not have.
 */
export function graphForTriggers(published: FlowGraph | null | undefined, draft: FlowGraph): FlowGraph {
  if (!published?.nodes?.length) return draft;
  const live = new Set(published.nodes.map(({ id }) => id));
  return { ...draft, nodes: [...published.nodes, ...(draft.nodes ?? []).filter(({ id }) => !live.has(id))] };
}

/**
 * Synchronizes Trigger rows with the trigger vertices in a flow graph.
 * Called from FlowService inside its transaction, whenever a graph is saved or
 * goes live. Idempotent.
 *
 * On every call:
 *   - New webhook vertices get a fresh Trigger row + Vault-backed SecretRef.
 *     The plaintext is returned to the caller for one-time reveal.
 *   - Orphan rows (existed before but vertex no longer in graph) are switched
 *     off, with the reason VERTEX_REMOVED. The Vault SecretRef is NOT touched
 *     here; only an explicit rotate destroys old secrets.
 *   - Existing rows for vertices in the graph take over the settings of the step,
 *     and are switched on again if they were switched off for a reason that is
 *     gone. One that a person switched off has no reason and stays off.
 *
 * EMITS NOTHING. Every event this reconcile produces comes back in `events` for
 * the caller — FlowService.update/revert — to flush after ITS commit, alongside
 * the caller's own. This runs inside the caller's graph-save transaction, so an
 * inline emit would both let a consumer observe a trigger.created/disabled for a
 * graph save that then rolled back, AND (being awaited) let an emitter failure
 * abort the save. Post-commit flushing closes both at once, and it subsumes the
 * fire-and-forget `.catch()` this used for trigger.disabled: an event flushed
 * after commit cannot roll the graph save back no matter how it fails.
 */
@Injectable()
export class TriggerSyncService {
  private readonly logger = new Logger(TriggerSyncService.name);

  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    private readonly crud: TriggerCrudService,
    private readonly events: KFEventEmitterV2,
  ) {}

  async rebuildForFlow(em: EntityManager, secrets: NewSecrets, organizationId: string, flowId: string, graph: FlowGraph, actorUserId: string, options: { isFirstPublish?: boolean } = {}): Promise<TriggerReconcile> {
    const webhookVertices = this.extractWebhookVertices(graph);
    const manualVertexIds = this.extractManualVertexIds(graph);
    const connectorWebhookVertices = this.extractConnectorWebhookVertices(graph);

    // Soft-deleted rows are auto-excluded (`deletedDate` is a @DeleteDateColumn),
    // so a vertex whose trigger was DELETEd through the admin API reads as
    // "has no trigger row" and gets a fresh one — the same treatment a
    // brand-new vertex gets. The schema's PARTIAL per-vertex unique index
    // (ux_triggers_flow_vertex_live) is what lets that INSERT land alongside
    // the tombstone (see TriggerCrudService.softDelete).
    const existingRows = await em.find(Trigger, {
      where: { organizationId, flowId },
      // Or the save of a row would write back the time that the poller has just moved on (svc-116-02).
      lock: { mode: 'pessimistic_write' },
    });
    const existingByVertex = new Map(existingRows.map((r) => [r.vertexId, r]));

    const result: TriggerSecretReveal[] = [];
    const events: PendingEmit[] = [];
    const newTriggers: Array<{ vertexId: string; config: WebhookTriggerConfig }> = [];

    /** Switches the trigger of a step that is back on again, unless a person switched it off. The caller saves it. */
    const resume = (row: Trigger): boolean => {
      if (!resumeTrigger(row)) return false;
      events.push({ via: 'send', name: 'trigger.updated', payload: { triggerId: row.triggerId, organizationId, flowId, actorUserId } });
      return true;
    };

    // For each generic webhook vertex: insert a new row if missing, or reconcile the
    // existing row's auth-config slice with the canvas toggle.
    for (const { vertexId, requireSignature } of webhookVertices) {
      const desired = configFromToggle(requireSignature);
      const existing = existingByVertex.get(vertexId);

      if (!existing) {
        newTriggers.push({ vertexId, config: { ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, ...desired } });
        continue;
      }

      const currentCfg = (existing.config as unknown as WebhookTriggerConfig | null) ?? DEFAULT_WEBHOOK_TRIGGER_CONFIG;
      const resumed = resume(existing);
      const drifted = currentCfg.signatureStrategy !== desired.signatureStrategy || currentCfg.signatureHeader !== desired.signatureHeader || currentCfg.timestampHeader !== desired.timestampHeader;
      if (drifted) existing.config = { ...currentCfg, ...desired };
      if (drifted || resumed) await em.save(Trigger, existing);
    }

    // For each connector-specific webhook trigger (e.g. Slack Events):
    // Insert a new Trigger row if missing. Connector triggers are always
    // signature-required. The signingSecretRefId is set by createForVertex.
    // The trigger config carries connector-specific fields (e.g. eventTypes).
    for (const { vertexId, componentId, extraConfig, desiredSignature } of connectorWebhookVertices) {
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
        newTriggers.push({ vertexId, config: initialConfig });
        continue;
      }

      // MED-4: reconcile the SIGNATURE slice from the override table.
      //
      // `buildConnectorWebhookExtraConfig` used to run only on row creation, so
      // a corrected override entry — wrong header name, wrong strategy, a
      // tightened replayWindowSeconds, a newly-declared secretProvenance — never
      // reached rows provisioned before the correction. A shipped
      // signature-verification bug could not be remediated by a code fix alone.
      // This also un-sticks the MED-2 downgrade: the strategy is restored on the
      // next flow save, mirroring what the generic arm above already does.
      //
      // What is NOT reconciled, deliberately:
      //  - `signingSecretRefId` and `signingSecretSupplied` — rewriting either
      //    would rotate or invalidate the secret of a WORKING trigger. A row
      //    whose provenance flips to VENDOR_MINTED therefore keeps its stale
      //    ref and simply reads as "awaiting", which ingress fails closed on.
      //  - `eventTypes` / `eventType` — user-authored filters with their own
      //    update path; clobbering them here would silently widen a filter.
      const currentCfg = existing.config ?? {};
      const nextCfg: Record<string, unknown> = { ...currentCfg };
      let signatureDrifted = false;

      // `componentId` identifies WHICH connector trigger this row is. The
      // vendor ingress controllers (GitHub, Zendesk) gate on it, so a row
      // missing it 401s every delivery. Rows provisioned before the tagging
      // landed (`8b2f5486`) carry no componentId; healing it here is the same
      // reconcile-on-save migration path MED-4 chose for the signature slice,
      // and it is safe to overwrite because the value is derived from the
      // vertex's own manifest, never from the client (the field is absent from
      // `WebhookTriggerConfigDTO` and the ValidationPipe whitelists).
      if (currentCfg.componentId !== componentId) {
        nextCfg.componentId = componentId;
        signatureDrifted = true;
      }

      for (const key of CONNECTOR_MANAGED_SIGNATURE_KEYS) {
        const desired = resolveConnectorManagedValue(desiredSignature, key);
        if (desired === undefined) {
          // Neither the table nor the platform declares this key, so it must
          // genuinely be absent — `secretProvenance` on a platform-minted
          // vendor is the only case today.
          if (currentCfg[key] !== undefined) {
            delete nextCfg[key];
            signatureDrifted = true;
          }
        } else if (currentCfg[key] !== desired) {
          nextCfg[key] = desired;
          signatureDrifted = true;
        }
      }
      if (signatureDrifted) {
        this.logger.log('Reconciled connector trigger signature config from the override table', {
          trigger_id: existing.triggerId,
          flow_id: flowId,
          org_id: organizationId,
          component_id: componentId,
        });
        existing.config = nextCfg;
      }
      const resumed = resume(existing);
      if (signatureDrifted || resumed) await em.save(Trigger, existing);
    }

    // The secrets of all of them at once: their values are made outside this transaction, which begins again for it.
    secrets.require(Object.assign({}, ...newTriggers.map(({ vertexId, config }) => this.crud.secretsForVertex(flowId, vertexId, config))) as Record<string, CreateSecretRefDTO>);
    for (const { vertexId, config } of newTriggers) {
      const { signingSecret, pollingSecret, events: createdEvents } = await this.crud.createForVertex(em, secrets, organizationId, flowId, vertexId, actorUserId, config);
      events.push(...createdEvents);
      const entry: TriggerSecretReveal = { vertexId };
      if (signingSecret) entry.signingSecret = signingSecret;
      if (pollingSecret) entry.pollingSecret = pollingSecret;
      result.push(entry);
    }

    // For each generic schedule_trigger vertex: insert a new row if missing, or
    // reconcile the existing row's config + recompute nextFireAt when cron/timezone changed.
    // A malformed config is skipped and reported: a draft with it may be saved, but not published.
    const { schedules, invalidSchedules } = await this.compileSchedules(em, organizationId, graph);
    for (const { vertexId, message } of invalidSchedules) this.logger.warn(`Skipping malformed schedule trigger on vertex ${vertexId}: ${message}`);
    for (const { vertexId, config, nextFireAt } of schedules) {
      const existing = existingByVertex.get(vertexId);
      if (existing) {
        const prev = existing.config as unknown as { cron?: string; timezone?: string };
        const cronChanged = prev?.cron !== config.cron || prev?.timezone !== config.timezone;
        existing.config = config as unknown as Record<string, unknown>;
        // The time that a switched-off schedule was due at has passed: it would fire at once. So has that of a
        // flow which was never published, since the poller left it alone (svc-115-07).
        if (resume(existing) || options.isFirstPublish || cronChanged || existing.nextFireAt == null) existing.nextFireAt = nextFireAt;
        await em.save(Trigger, existing);
      } else {
        const { events: createdEvents } = await this.crud.createScheduleForVertex(em, organizationId, flowId, vertexId, actorUserId, config, nextFireAt);
        events.push(...createdEvents);
      }
    }

    // Switch off the rows whose vertex is gone from the graph.
    // W14: emit `trigger.disabled` so listeners (audit, metrics) can react to
    // orphan teardowns triggered by graph edits, not just flow deletes.
    const presentVertexIds = new Set([...webhookVertices.map((v) => v.vertexId), ...manualVertexIds, ...connectorWebhookVertices.map((v) => v.vertexId), ...[...schedules, ...invalidSchedules].map((v) => v.vertexId)]);
    for (const row of existingRows) {
      if (presentVertexIds.has(row.vertexId)) continue;
      if (row.enabled) {
        row.enabled = false;
        row.disabledReason = TriggerDisabledReasonENUM.VERTEX_REMOVED;
        await em.save(Trigger, row);

        // Collected, not emitted: `enabled = false` is the durable state, and
        // the event is observability for downstream consumers. Deferring it to
        // the caller's post-commit flush keeps the original invariant — a
        // failed event must not roll back the graph save — while also making
        // the event impossible to observe for a save that rolls back, which the
        // old fire-and-forget emit could not promise.
        events.push({
          via: 'send',
          name: 'trigger.disabled',
          payload: {
            triggerId: row.triggerId,
            flowId: row.flowId,
            organizationId: row.organizationId,
            reason: 'vertex_removed',
            kind: row.kind ?? TriggerKindENUM.WEBHOOK,
          },
        });
      }
    }

    const switchedOff = existingRows.filter((row) => !row.enabled && presentVertexIds.has(row.vertexId)).map((row) => row.vertexId);
    return { secrets: result, events, invalidSchedules, switchedOff };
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

  /** The schedules of the graph that could not run. Changes nothing, for a caller that has not saved the graph yet. */
  async findInvalidSchedules(em: EntityManager, organizationId: string, graph: FlowGraph): Promise<TriggerReconcile['invalidSchedules']> {
    return (await this.compileSchedules(em, organizationId, graph)).invalidSchedules;
  }

  private async compileSchedules(
    em: EntityManager,
    organizationId: string,
    graph: FlowGraph,
  ): Promise<{ schedules: Array<{ vertexId: string } & ReturnType<TriggerCrudService['compileAndSeedSchedule']>>; invalidSchedules: TriggerReconcile['invalidSchedules'] }> {
    const schedules: Array<{ vertexId: string } & ReturnType<TriggerCrudService['compileAndSeedSchedule']>> = [];
    const invalidSchedules: TriggerReconcile['invalidSchedules'] = [];
    const vertices = this.extractScheduleVertices(graph);
    if (vertices.length === 0) return { schedules, invalidSchedules };
    const org = await em.getRepository(Organization).findOne({ where: { organizationId } });
    for (const { vertexId, rawConfig } of vertices) {
      try {
        schedules.push({ vertexId, ...this.crud.compileAndSeedSchedule(rawConfig, org?.runsMinScheduleIntervalSeconds ?? 900) });
      } catch (err) {
        const { message } = err as Error;
        const { zone } = err instanceof BadRequestException ? (err.getResponse() as { zone?: string }) : {};
        invalidSchedules.push({ vertexId, message, ...(zone !== undefined && { zone }) });
      }
    }
    return { schedules, invalidSchedules };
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
   * These vertices always require signature verification and carry optional
   * connector-specific config fields.
   *
   * MANIFEST-DRIVEN — there is deliberately no per-vendor branch here. Both the
   * membership test and the config it produces come from
   * `CONNECTOR_WEBHOOK_TRIGGER_INDEX`, so a new webhook trigger appears the
   * moment svc's runner pin carries its manifest. The only reason to touch svc
   * for a new trigger is a genuinely novel signature scheme, which is declared
   * once in `connectorWebhookTriggers.ts` — never here.
   */
  private extractConnectorWebhookVertices(graph: FlowGraph): Array<{
    vertexId: string;
    componentId: string;
    extraConfig: Record<string, unknown>;
    desiredSignature: Record<string, unknown>;
  }> {
    const vertices: Array<{ vertexId: string; componentId: string; extraConfig: Record<string, unknown>; desiredSignature: Record<string, unknown> }> = [];
    for (const node of graph.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const data = node.data as ComponentNodeData;
      const componentId = data?.componentId;
      if (!componentId) continue;

      const spec = CONNECTOR_WEBHOOK_TRIGGER_INDEX.get(componentId);
      if (!spec) continue;

      vertices.push({
        vertexId: node.id,
        componentId,
        extraConfig: buildConnectorWebhookExtraConfig(spec, data),
        // MED-4: the same authority the create path uses, carried separately so
        // the reconcile can compare against it WITHOUT the canvas-authored
        // event filters that ride along in `extraConfig`.
        desiredSignature: buildConnectorWebhookSignatureConfig(spec),
      });
    }
    return vertices;
  }
}
