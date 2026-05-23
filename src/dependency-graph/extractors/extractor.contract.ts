import type { Repository } from 'typeorm';
import type { EdgeKindENUM, FlowDependencyEdgeSourceLocation, FlowSecretBinding, FlowVersion, NodeTypeENUM } from '@kineticflux/shared-dto';

export const EDGE_EXTRACTOR = Symbol('EDGE_EXTRACTOR');

export interface ExtractorSource {
  id: string;
  organizationId: string;
  currentVersion: FlowVersion;
}

export interface ExtractorContext {
  flowSecretBindingRepo: Repository<FlowSecretBinding>;
}

export interface ExtractedEdge {
  targetType: NodeTypeENUM;
  targetId: string;
  edgeKind: EdgeKindENUM;
  sourceLocation: FlowDependencyEdgeSourceLocation;
}

export interface EdgeExtractor {
  readonly edgeKind: EdgeKindENUM;
  readonly sourceType: NodeTypeENUM;
  extract(source: ExtractorSource, ctx: ExtractorContext): Promise<ExtractedEdge[]>;
}
