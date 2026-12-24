import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NodeTypeENUM } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';

@Injectable()
export class DependencyGraphSyncService {
  private readonly log = new Logger(DependencyGraphSyncService.name);

  // SVC-PERF-009: FlowService.rebuildBindings emits one
  // flow_secret_binding.created/deleted event PER ROW changed (needed for
  // mutation-audit.consumer.ts's per-binding audit trail — those events can't
  // be collapsed into one coalesced event without losing that granularity).
  // Each event used to independently trigger the FULL extractEdgesForFlow
  // (reload the flow + publishedVersion, run every extractor, take a per-flow
  // pg_advisory_xact_lock, delete+insert) — so a save changing K bindings did
  // K redundant full re-extractions of the identical flow, PLUS one more from
  // flow.draft.updated/flow.published on the same save.
  //
  // Coalesce at the extraction call site instead: track one in-flight
  // extraction per (org, flow). A request for a flow already being extracted
  // joins the SAME in-flight promise rather than starting a duplicate; if a
  // request arrives while an extraction is running, exactly one trailing
  // re-run fires after it finishes so a change that arrived mid-extraction is
  // never silently dropped. Net effect: a save with K binding changes plus a
  // publish/draft-update event does at most 2 real extractions (the in-flight
  // one plus at most one trailing re-run) instead of K+1.
  private readonly inFlightExtractions = new Map<string, Promise<void>>();
  private readonly pendingRerun = new Set<string>();

  constructor(private readonly graph: DependencyGraphService) {}

  private extractEdgesCoalesced(flowId: string, organizationId: string): Promise<void> {
    const key = `${organizationId}:${flowId}`;
    const existing = this.inFlightExtractions.get(key);
    if (existing) {
      this.pendingRerun.add(key);
      return existing;
    }

    const run = this.graph
      .extractEdgesForFlow(flowId, organizationId)
      .then(() => undefined)
      .finally(() => {
        this.inFlightExtractions.delete(key);
        if (this.pendingRerun.delete(key)) {
          // A change arrived while this extraction was running — re-run once
          // more so it isn't dropped. Fire-and-forget: listeners in this
          // service are already fire-and-forget relative to the save txn.
          this.extractEdgesCoalesced(flowId, organizationId).catch((err: unknown) => {
            this.log.error(`trailing re-extraction failed for flow ${flowId}: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      });

    this.inFlightExtractions.set(key, run);
    return run;
  }

  @OnEvent('flow.published')
  async onFlowPublished(payload: { flowId: string; organizationId: string; flowVersionId: string; actorUserId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.extractEdgesCoalesced(payload.flowId, payload.organizationId);
  }

  /** Another version is the published one now. (svc-049-04) */
  @OnEvent('flow.reverted')
  async onFlowReverted(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.extractEdgesCoalesced(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow.draft.updated')
  async onFlowDraftUpdated(payload: { flowId: string; organizationId: string; flowVersionId: string; hasPublishedVersion: boolean }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    if (payload.hasPublishedVersion) return; // published edges are authoritative
    await this.extractEdgesCoalesced(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow_secret_binding.created')
  async onBindingCreated(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.extractEdgesCoalesced(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow_secret_binding.deleted')
  async onBindingDeleted(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.extractEdgesCoalesced(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow.deleted')
  async onFlowDeleted(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.graph.purgeBySource({ organizationId: payload.organizationId, sourceId: payload.flowId });
    await this.graph.purgeByTarget({ organizationId: payload.organizationId, targetId: payload.flowId });
  }

  @OnEvent('flow.restored')
  async onFlowRestored(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.extractEdgesCoalesced(payload.flowId, payload.organizationId);
  }

  @OnEvent('connector_instance.deleted')
  async onConnectorInstanceDeleted(payload: { connectorInstanceId: string; organizationId: string }): Promise<void> {
    if (!payload?.connectorInstanceId || !payload?.organizationId) return;
    await this.graph.purgeByTarget({ organizationId: payload.organizationId, targetId: payload.connectorInstanceId, targetType: NodeTypeENUM.CONNECTOR_INSTANCE });
  }

  @OnEvent('secretref.deleted')
  async onSecretRefDeleted(payload: { secretRefId: string; organizationId: string }): Promise<void> {
    if (!payload?.secretRefId || !payload?.organizationId) return;
    await this.graph.purgeByTarget({ organizationId: payload.organizationId, targetId: payload.secretRefId, targetType: NodeTypeENUM.SECRET_REF });
  }
}
