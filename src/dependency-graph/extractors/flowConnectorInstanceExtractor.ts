import { Injectable } from '@nestjs/common';
import { EdgeKindENUM, NodeTypeENUM } from '@kineticflux/shared-dto';
import type { EdgeExtractor, ExtractedEdge, ExtractorContext, ExtractorSource } from './extractor.contract';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// v1 known keys. Components are inconsistent — Input.connectorInstance emits
// camelCase, but a handful of older connector components (ADP) declared their
// input as snake_case. Match both spellings until the inputs are normalized.
const CONNECTOR_KEYS = [
  'connectorInstanceId',
  'connectionInstanceId',
  'connector_instance_id',
  'connection_instance_id',
] as const;

@Injectable()
export class FlowConnectorInstanceExtractor implements EdgeExtractor {
  readonly edgeKind = EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE;
  readonly sourceType = NodeTypeENUM.FLOW;

  async extract(source: ExtractorSource, _ctx: ExtractorContext): Promise<ExtractedEdge[]> {
    const nodes = (source.currentVersion?.data?.nodes ?? []) as Array<{ id?: unknown; data?: Record<string, unknown> }>;
    const out: ExtractedEdge[] = [];
    for (const node of nodes) {
      const vertexId = typeof node?.id === 'string' && node.id.length > 0 ? node.id : null;
      if (!vertexId) continue;
      const data = (node.data ?? {}) as Record<string, unknown>;
      const componentName = typeof data.componentName === 'string' ? data.componentName
        : typeof data.label === 'string' ? data.label
        : vertexId;
      const componentVersion = typeof data.componentVersion === 'number' ? data.componentVersion : 1;
      for (const key of CONNECTOR_KEYS) {
        const v = data[key];
        if (typeof v !== 'string' || !UUID_RE.test(v)) continue;
        out.push({
          targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
          targetId: v,
          edgeKind: this.edgeKind,
          sourceLocation: {
            vertexId,
            inputName: key,
            componentName,
            componentVersion,
          },
        });
      }
    }
    return out;
  }
}
