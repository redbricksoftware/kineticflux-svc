import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { COMPONENT_NODE_TYPE, type ComponentNodeData, DEFAULT_WEBHOOK_TRIGGER_CONFIG, type FlowGraph, SignatureStrategyENUM, Trigger, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { TriggerCrudService } from './triggerCrud.service.js';

const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';
const MANUAL_TRIGGER_COMPONENT_ID = 'generic.manual_trigger';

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
      timestampHeader: null,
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
  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    private readonly crud: TriggerCrudService,
  ) {}

  async rebuildForFlow(em: EntityManager, organizationId: string, flowId: string, graph: FlowGraph, actorUserId: string): Promise<{ vertexId: string; signingSecret?: string; pollingSecret?: string }[]> {
    const webhookVertices = this.extractWebhookVertices(graph);
    const manualVertexIds = this.extractManualVertexIds(graph);

    const existingRows = await em.find(Trigger, {
      where: { organizationId, flowId },
    });
    const existingByVertex = new Map(existingRows.map((r) => [r.vertexId, r]));

    const result: { vertexId: string; signingSecret?: string; pollingSecret?: string }[] = [];

    // For each webhook vertex: insert a new row if missing, or reconcile the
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

    // Soft-delete rows whose vertex is gone from the graph.
    const presentVertexIds = new Set([
      ...webhookVertices.map((v) => v.vertexId),
      ...manualVertexIds,
    ]);
    for (const row of existingRows) {
      if (presentVertexIds.has(row.vertexId)) continue;
      if (row.enabled) {
        row.enabled = false;
        await em.save(Trigger, row);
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
}
