import { Injectable } from '@nestjs/common';
import { EdgeKindENUM, NodeTypeENUM } from '@kineticflux/shared-dto';
import { connectorInputsOf } from '../../flows/services/connectorInputs.js';
import type { EdgeExtractor, ExtractedEdge, ExtractorContext, ExtractorSource } from './extractor.contract.js';

@Injectable()
export class FlowConnectorInstanceExtractor implements EdgeExtractor {
  readonly edgeKind = EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE;
  readonly sourceType = NodeTypeENUM.FLOW;

  extract(source: ExtractorSource, _ctx: ExtractorContext): Promise<ExtractedEdge[]> {
    const nodes = (source.currentVersion?.data?.nodes ?? []) as Array<{ id?: unknown; data?: Record<string, unknown> }>;
    const out: ExtractedEdge[] = [];
    for (const node of nodes) {
      const vertexId = typeof node?.id === 'string' && node.id.length > 0 ? node.id : null;
      if (!vertexId) continue;
      const data = node.data ?? {};
      const componentName = typeof data.componentName === 'string' ? data.componentName : typeof data.label === 'string' ? data.label : vertexId;
      const componentVersion = typeof data.componentVersion === 'number' ? data.componentVersion : 1;
      for (const { inputName, connectorInstanceId } of connectorInputsOf(data)) {
        out.push({
          targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
          targetId: connectorInstanceId,
          edgeKind: this.edgeKind,
          sourceLocation: {
            vertexId,
            inputName,
            componentName,
            componentVersion,
          },
        });
      }
    }
    return Promise.resolve(out);
  }
}
