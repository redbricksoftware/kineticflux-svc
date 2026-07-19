import { Injectable } from '@nestjs/common';
import { EdgeKindENUM, NodeTypeENUM } from '@kineticflux/shared-dto';
import { In } from 'typeorm';
import type { EdgeExtractor, ExtractedEdge, ExtractorContext, ExtractorSource } from './extractor.contract.js';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

@Injectable()
export class FlowSecretRefExtractor implements EdgeExtractor {
  readonly edgeKind = EdgeKindENUM.FLOW_USES_SECRET_REF;
  readonly sourceType = NodeTypeENUM.FLOW;

  /**
   * SVC-BUG-289: derive FLOW_USES_SECRET_REF edges from the PUBLISHED
   * FlowVersion graph (`source.currentVersion` — DependencyGraphService.
   * extractEdgesForFlow loads the flow's publishedVersion), NOT from the
   * draft-tracked FlowSecretBinding table.
   *
   * Why the old binding-table read was unsafe: FlowService.rebuildBindings
   * DELETE+re-inserts the binding rows from the DRAFT graph on every save. A
   * FLOW_EDIT user who removes a secret field in a draft (without publishing)
   * emptied the secret's binding row, so the next re-extraction (binding event
   * OR the nightly reconciler — both call extractEdgesForFlow) tore down the
   * edge that a still-PUBLISHED flow depended on. The DELETE gate then saw 0
   * dependents and hard-deleted the Vault path + row, breaking the running
   * flow with no recovery. Reading the published graph makes the gate reflect
   * what the PUBLISHED flow actually uses, independent of draft edits — parity
   * with FlowConnectorInstanceExtractor, which reads connector refs from the
   * same published node data.
   *
   * Secret field names vary per component (unlike the connector extractor's
   * fixed `connectorInstanceId` key), so we can't key off a name. Instead we
   * collect every top-level string field whose value is UUID-shaped and confirm
   * it against this org's SecretRef table — membership is the discriminator, so
   * connector-instance ids, foreign-org ids and coincidental UUIDs never
   * produce a secret edge.
   */
  async extract(source: ExtractorSource, ctx: ExtractorContext): Promise<ExtractedEdge[]> {
    const nodes = (source.currentVersion?.data?.nodes ?? []) as Array<{ id?: unknown; data?: Record<string, unknown> }>;

    const candidates: Array<{ vertexId: string; fieldKey: string; secretRefId: string; componentName: string; componentVersion: number }> = [];
    const candidateIds = new Set<string>();
    for (const node of nodes) {
      const vertexId = typeof node?.id === 'string' && node.id.length > 0 ? node.id : null;
      if (!vertexId) continue;
      const data = node.data ?? {};
      const componentName = typeof data.componentName === 'string' ? data.componentName : typeof data.label === 'string' ? data.label : vertexId;
      const componentVersion = typeof data.componentVersion === 'number' ? data.componentVersion : 1;
      for (const [fieldKey, value] of Object.entries(data)) {
        if (typeof value !== 'string' || !UUID_RE.test(value)) continue;
        candidates.push({ vertexId, fieldKey, secretRefId: value, componentName, componentVersion });
        candidateIds.add(value);
      }
    }
    if (candidateIds.size === 0) return [];

    // Org-scoped confirmation on the read replica — only UUIDs that are real
    // secret refs in THIS org become edges.
    const known = await ctx.secretRefRepo.find({
      where: { secretRefId: In([...candidateIds]), organizationId: source.organizationId },
      select: { secretRefId: true },
    });
    const knownIds = new Set(known.map((s) => s.secretRefId));
    if (knownIds.size === 0) return [];

    // BUG-290: de-dupe by (vertexId, secretRefId). A node referencing the same
    // secret in two fields must yield ONE edge — the partial-unique index on
    // (org, sourceId, targetId, edgeKind, sourceVertexId) does NOT include the
    // field/inputName, so two edges would 23505 on insert.
    const seen = new Set<string>();
    const out: ExtractedEdge[] = [];
    for (const c of candidates) {
      if (!knownIds.has(c.secretRefId)) continue;
      const identity = `${c.vertexId}::${c.secretRefId}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      out.push({
        targetType: NodeTypeENUM.SECRET_REF,
        targetId: c.secretRefId,
        edgeKind: this.edgeKind,
        sourceLocation: {
          vertexId: c.vertexId,
          inputName: `data.${c.fieldKey}`,
          componentName: c.componentName,
          componentVersion: c.componentVersion,
        },
      });
    }
    return out;
  }
}
