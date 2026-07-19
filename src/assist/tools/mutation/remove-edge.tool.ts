import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';

const Input = z
  .object({
    sourceVertexId: vertexIdString(),
    targetVertexId: vertexIdString(),
    sourceOutput: z.string().min(1).optional(),
    targetInput: z.string().min(1).optional(),
  })
  .strict();
const Output = z.object({ removedEdgeCount: z.number() });

export const removeEdgeTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.REMOVE_EDGE,
  description:
    'Disconnect vertices in the working flow. With only sourceVertexId + targetVertexId, removes EVERY edge between that pair; pass sourceOutput/targetInput (handle names from get_vertex_handles) to remove one specific connection. Errors if no matching edge exists — never claim a disconnection you didn\'t perform.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Body is synchronous; wrapped in Promise.resolve().then(...) so throws
  // surface as rejected Promises (matching the handler contract) without a
  // no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const workingFlowData = ctx.workingFlowData!;
      const edges = workingFlowData.edges;
      const isMatch = (e: FlowEdge) =>
        e.source === args.sourceVertexId && e.target === args.targetVertexId && (args.sourceOutput === undefined || e.sourceHandle === args.sourceOutput) && (args.targetInput === undefined || e.targetHandle === args.targetInput);

      const removedEdgeCount = edges.filter(isMatch).length;
      if (removedEdgeCount === 0) {
        throw new Error(`no edge found from ${args.sourceVertexId} to ${args.targetVertexId}`);
      }

      // Mutate the existing edges array in place — ctx.workingFlowData object
      // identity must be preserved.
      const keptEdges = edges.filter((e: FlowEdge) => !isMatch(e));
      edges.splice(0, edges.length, ...keptEdges);

      return { removedEdgeCount };
    }),
};
