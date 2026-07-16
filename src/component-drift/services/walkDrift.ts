import type { ComponentManifestDTO, FlowComponentDriftRow } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { COMPONENT_NODE_TYPE, type ComponentNodeData } from '@kineticflux/shared-dto/components/component-node.dto';

/**
 * Pure per-graph drift walk shared by ComponentDriftService (per-flow report)
 * and FlowDriftSummaryService (org batch). Returns one row per component vertex
 * whose stamped manifest version is older than the live registry version.
 */
export function walkDrift(graph: FlowGraph | null | undefined, manifestsById: Map<string, ComponentManifestDTO>): FlowComponentDriftRow[] {
  const drift: FlowComponentDriftRow[] = [];
  for (const node of graph?.nodes ?? []) {
    if (node.type !== COMPONENT_NODE_TYPE) continue;
    const data = node.data as ComponentNodeData;
    const live = manifestsById.get(data.componentId);
    if (!live) continue;
    const stamped = data.componentVersion ?? 1;
    if (stamped >= live.version) continue;

    const entries = live.changelog.filter((e) => e.version > stamped && e.version <= live.version).sort((a, b) => a.version - b.version);
    const hasBreaking = entries.some((e) => e.breaking);

    drift.push({ vertexId: node.id, componentId: data.componentId, stampedVersion: stamped, liveVersion: live.version, hasBreaking, entries: [...entries] });
  }
  return drift;
}
