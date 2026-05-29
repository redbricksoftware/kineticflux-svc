import { Injectable } from '@nestjs/common';
import { EdgeKindENUM, NodeTypeENUM } from '@kineticflux/shared-dto';
import type { EdgeExtractor, ExtractedEdge, ExtractorContext, ExtractorSource } from './extractor.contract.js';

@Injectable()
export class FlowSecretRefExtractor implements EdgeExtractor {
  readonly edgeKind = EdgeKindENUM.FLOW_USES_SECRET_REF;
  readonly sourceType = NodeTypeENUM.FLOW;

  async extract(source: ExtractorSource, ctx: ExtractorContext): Promise<ExtractedEdge[]> {
    const bindings = await ctx.flowSecretBindingRepo.find({
      where: { flowId: source.id, organizationId: source.organizationId },
    });
    if (bindings.length === 0) return [];

    const nodesById = new Map<string, { componentName: string; componentVersion: number }>();
    const nodes = (source.currentVersion?.data?.nodes ?? []) as Array<{ id?: unknown; data?: Record<string, unknown> }>;
    for (const node of nodes) {
      const id = typeof node?.id === 'string' ? node.id : null;
      if (!id) continue;
      const data = (node.data ?? {}) as Record<string, unknown>;
      const componentName = typeof data.componentName === 'string' ? data.componentName
        : typeof data.label === 'string' ? data.label
        : id;
      const componentVersion = typeof data.componentVersion === 'number' ? data.componentVersion : 1;
      nodesById.set(id, { componentName, componentVersion });
    }

    return bindings.map((b) => {
      const meta = nodesById.get(b.nodeId) ?? { componentName: b.nodeId, componentVersion: 1 };
      return {
        targetType: NodeTypeENUM.SECRET_REF,
        targetId: b.secretRefId,
        edgeKind: this.edgeKind,
        sourceLocation: {
          vertexId: b.nodeId,
          inputName: b.fieldPath,
          componentName: meta.componentName,
          componentVersion: meta.componentVersion,
        },
      };
    });
  }
}
