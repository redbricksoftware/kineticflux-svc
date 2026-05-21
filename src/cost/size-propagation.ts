// svc/src/cost/size-propagation.ts
import type { FlowGraph, FlowNode } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import type { ComponentManifestDTO, OutputDefinitionDTO } from '@kineticflux/shared-dto/dist/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/dist/cost/component-cost-contract.dto';
import { topoSortVertices } from './topo-sort';

export interface SizePropagationResult {
  /** Resolved char size of each vertex's output, keyed by vertex id. */
  outputCharSize: Map<string, number>;
  /** Vertices whose contract requires a sample but none was provided. */
  missingSampleVertexIds: string[];
}

function getComponentId(node: FlowNode): string | null {
  const id = node.data?.['componentId'];
  return typeof id === 'string' ? id : null;
}

function isHandleOutput(manifest: ComponentManifestDTO, sourceHandle: string | null | undefined): boolean {
  if (!sourceHandle) return false;
  const out: OutputDefinitionDTO | undefined = manifest.outputs.find((o) => o.name === sourceHandle);
  return !!out && out.type === 'HANDLE';
}

export function propagateSizes(flowData: FlowGraph, manifestById: Record<string, ComponentManifestDTO>, sampleSizesByVertexId: Record<string, number>): SizePropagationResult {
  const order = topoSortVertices(flowData);
  const outputCharSize = new Map<string, number>();
  const missing: string[] = [];

  // Pre-index inbound edges per target.
  const inbound = new Map<string, Array<{ source: string; sourceHandle?: string | null; targetHandle?: string | null }>>();
  for (const n of flowData.nodes ?? []) inbound.set(n.id, []);
  for (const e of flowData.edges ?? []) {
    const list = inbound.get(e.target);
    if (list) {
      list.push({
        source: e.source,
        sourceHandle: e.sourceHandle ?? null,
        targetHandle: e.targetHandle ?? null,
      });
    }
  }

  const nodeById = new Map<string, FlowNode>();
  for (const n of flowData.nodes ?? []) nodeById.set(n.id, n);

  for (const id of order) {
    const node = nodeById.get(id);
    if (!node) {
      outputCharSize.set(id, 0);
      continue;
    }

    const componentId = getComponentId(node);
    const manifest = componentId ? manifestById[componentId] : undefined;
    const contract: ComponentCostContractDTO | undefined = manifest?.costContract;

    if (!contract) {
      outputCharSize.set(id, 0);
      continue;
    }

    // Vertices that emit handles only (llmHandle / agent) carry no char-output budget.
    // llmCall also has no outputSize field — its output is schema-structured JSON
    // whose size is estimated separately during cost calculation.
    // loop has no outputSize field — iteration cost is handled by the Loop multiplier pass.
    if (contract.kind === 'llmHandle' || contract.kind === 'agent' || contract.kind === 'llmCall' || contract.kind === 'loop') {
      outputCharSize.set(id, 0);
      continue;
    }

    const outputSize = contract.outputSize;

    switch (outputSize.kind) {
      case 'fixed':
        outputCharSize.set(id, outputSize.chars);
        break;
      case 'unknown': {
        const sample = sampleSizesByVertexId[id];
        if (typeof sample === 'number' && sample >= 0) {
          outputCharSize.set(id, sample);
        } else {
          outputCharSize.set(id, 0);
          missing.push(id);
        }
        break;
      }
      case 'echoInput': {
        let sum = 0;
        for (const edge of inbound.get(id) ?? []) {
          const upstreamNode = nodeById.get(edge.source);
          const upstreamComponentId = upstreamNode ? getComponentId(upstreamNode) : null;
          const upstreamManifest = upstreamComponentId ? manifestById[upstreamComponentId] : undefined;
          // Handle-typed source edges carry typed wiring, not data bytes — skip them.
          if (upstreamManifest && isHandleOutput(upstreamManifest, edge.sourceHandle)) continue;
          sum += outputCharSize.get(edge.source) ?? 0;
        }
        outputCharSize.set(id, sum);
        break;
      }
      default: {
        const _exhaustive: never = outputSize;
        void _exhaustive;
        outputCharSize.set(id, 0);
      }
    }
  }

  return { outputCharSize, missingSampleVertexIds: missing };
}
