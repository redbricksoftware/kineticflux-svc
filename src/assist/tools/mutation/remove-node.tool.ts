import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';

const Input = z.object({ vertexId: vertexIdString() }).strict();
const Output = z.object({ removed: z.boolean(), removedEdgeCount: z.number() });

export const removeNodeTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.REMOVE_NODE,
  description:
    'Remove one vertex from the working flow, together with every edge connected to it. Use this whenever a step is being replaced or is no longer wanted — e.g. the user changes their mind about a vendor or asks to drop a step. NEVER tell the user a step was removed unless this tool was actually called and succeeded. After a removal, re-wire the gap (add_edge) and run check_flow_readiness.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Body is synchronous; wrapped in Promise.resolve().then(...) so throws
  // surface as rejected Promises (matching the handler contract) without a
  // no-op async (require-await). Removing a trigger vertex is ALLOWED —
  // readiness's NO_TRIGGER catches the resulting state, same layering as
  // everything else.
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const workingFlowData = ctx.workingFlowData!;
      const nodes = workingFlowData.nodes;
      const node = nodes.find((n: FlowNode) => n.id === args.vertexId);
      if (!node) throw new Error(`vertex not found: ${args.vertexId}`);

      // Mutate the existing nodes array in place — ctx.workingFlowData object
      // identity must be preserved (matches how add_edge pushes onto the
      // existing array; splicing here keeps the same array reference).
      const keptNodes = nodes.filter((n: FlowNode) => n.id !== args.vertexId);
      nodes.splice(0, nodes.length, ...keptNodes);

      const edges = workingFlowData.edges;
      const keptEdges = edges.filter((e: FlowEdge) => e.source !== args.vertexId && e.target !== args.vertexId);
      const removedEdgeCount = edges.length - keptEdges.length;
      edges.splice(0, edges.length, ...keptEdges);

      return { removed: true, removedEdgeCount };
    }),
};
