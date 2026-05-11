import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { COMPONENT_NODE_TYPE, type ComponentNodeData, type FlowGraph, Trigger } from '@kineticflux/shared-dto';
import { TriggerCrudService } from './triggerCrud.service';

const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';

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

  async rebuildForFlow(
    em: EntityManager,
    organizationId: string,
    flowId: string,
    graph: FlowGraph,
    actorUserId: string,
  ): Promise<{ vertexId: string; signingSecret: string }[]> {
    const webhookVertexIds = this.extractWebhookVertexIds(graph);

    const existingRows = await em.find(Trigger, {
      where: { organizationId, flowId },
    });
    const existingByVertex = new Map(existingRows.map((r) => [r.vertexId, r]));

    const result: { vertexId: string; signingSecret: string }[] = [];

    // Insert rows for new vertices.
    for (const vertexId of webhookVertexIds) {
      if (existingByVertex.has(vertexId)) continue;
      const { plaintext } = await this.crud.createForVertex(em, organizationId, flowId, vertexId, actorUserId);
      if (plaintext) result.push({ vertexId, signingSecret: plaintext });
    }

    // Soft-delete rows whose vertex is gone from the graph.
    const presentVertexIds = new Set(webhookVertexIds);
    for (const row of existingRows) {
      if (presentVertexIds.has(row.vertexId)) continue;
      if (row.enabled) {
        row.enabled = false;
        await em.save(Trigger, row);
      }
    }

    return result;
  }

  private extractWebhookVertexIds(graph: FlowGraph): string[] {
    const ids: string[] = [];
    for (const node of graph.nodes ?? []) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const data = node.data as ComponentNodeData;
      if (data?.componentId === WEBHOOK_TRIGGER_COMPONENT_ID) {
        ids.push(node.id);
      }
    }
    return ids;
  }
}
