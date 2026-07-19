import type { Repository } from 'typeorm';
import type { EdgeKindENUM, FlowDependencyEdgeSourceLocation, FlowVersion, NodeTypeENUM, SecretRef } from '@kineticflux/shared-dto';

export const EDGE_EXTRACTOR = Symbol('EDGE_EXTRACTOR');

export interface ExtractorSource {
  id: string;
  organizationId: string;
  currentVersion: FlowVersion;
}

export interface ExtractorContext {
  // Read replica for confirming which graph-referenced UUIDs are real secret
  // refs in this org (SVC-BUG-289: edges derive from the PUBLISHED graph, not
  // the draft-tracked FlowSecretBinding table).
  secretRefRepo: Repository<SecretRef>;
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
