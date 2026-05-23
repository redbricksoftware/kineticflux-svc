import type { EdgeKindENUM, NodeTypeENUM } from '@kineticflux/shared-dto';

export interface GraphNode {
  id: string;
  type: NodeTypeENUM;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKindENUM;
}
