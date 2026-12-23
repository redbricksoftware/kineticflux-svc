import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/components/component.dto';

/**
 * The graph with the defaults of the manifests filled in, by the rules of the runner
 * (`applyDefaultInputs` in its executor): inputs that others depend on come first, and an
 * input that is not active gets no default. The canvas does not store defaults.
 */
export function withDefaultInputs(flowData: FlowGraph, manifestById: Record<string, ComponentManifestDTO>): FlowGraph {
  return {
    ...flowData,
    nodes: (flowData.nodes ?? []).map((node) => {
      const manifest = manifestById[String(node.data?.['componentId'])];
      if (!manifest) return node;
      const data = { ...node.data };
      for (const gated of [false, true]) {
        for (const input of manifest.inputs) {
          if (!!input.activeWhen !== gated || data[input.name] !== undefined) continue;
          if (input.activeWhen && !Object.entries(input.activeWhen).every(([name, value]) => data[name] === value)) continue;
          const value = (input as { value?: unknown }).value;
          if (value !== undefined) data[input.name] = value;
        }
      }
      return { ...node, data };
    }),
  };
}
