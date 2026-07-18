import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';
import { dynamicOutputHandleNames, declaredFlowOutputs, fieldNames } from '../mutation/dynamic-handles.js';

const Input = z.object({ vertexId: vertexIdString() }).strict();
const Output = z.object({
  vertexId: z.string(),
  componentId: z.string(),
  inputs: z.array(z.string()),
  outputs: z.array(z.string()),
});

interface ManifestLike {
  componentId: string;
  inputs: Array<{ name: string; noHandle?: boolean }>;
  outputs: Array<{ name: string }>;
}

export const getVertexHandlesTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.GET_VERTEX_HANDLES,
  description:
    'List the wireable input/output handle NAMES for one vertex in the current flow, INCLUDING the dynamic per-field handles that do not appear in the static component schema: a Flow Input trigger exposes one output per declared input field, and a Return node exposes one input per declared output field. Call this to get the exact handle names for add_edge when wiring a callable/typed-I/O flow.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const nodes = ctx.workingFlowData!.nodes;
      const vertex = nodes.find((n) => n.id === args.vertexId);
      if (!vertex) {
        throw new Error(`vertex not found: ${args.vertexId}. Copy the exact id from add_node, generate_flow's refs map, or get_canvas_summary.`);
      }
      const data = vertex.data as Record<string, unknown>;
      const componentId = typeof data.componentId === 'string' ? data.componentId : '';
      const manifests = (ctx.services.components as { listManifests: () => ManifestLike[] }).listManifests();
      const m = manifests.find((x) => x.componentId === componentId);
      // Static wirable handles — drop noHandle config inputs (__fields/__inputs/__outputs).
      const staticInputs = m ? m.inputs.filter((i) => !i.noHandle).map((i) => i.name) : [];
      const staticOutputs = m ? m.outputs.map((o) => o.name) : [];
      // Dynamic per-field handles (invisible to the static manifest). Read-only.
      const dynamicOutputs = dynamicOutputHandleNames(componentId, data);
      const dynamicInputs = componentId === 'core.flow_return' ? fieldNames(declaredFlowOutputs(nodes)) : [];
      return {
        vertexId: args.vertexId,
        componentId,
        inputs: [...staticInputs, ...dynamicInputs],
        outputs: [...staticOutputs, ...dynamicOutputs],
      };
    }),
};
