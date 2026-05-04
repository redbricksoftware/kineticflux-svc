import { randomUUID } from 'crypto';
import { z } from 'zod';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types';

const Input = z.object({
  sourceVertexId: z.string().min(1),
  sourceOutput: z.string().min(1),
  targetVertexId: z.string().min(1),
  targetInput: z.string().min(1),
}).strict();
const Output = z.object({ edgeId: z.string() });

export const addEdgeTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.ADD_EDGE,
  description: 'Connect a source vertex output to a target vertex input. Both vertices must already exist in the working flow.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    const verts = ctx.workingFlowData.vertices as Array<{ id: string }>;
    if (!verts.find((v) => v.id === args.sourceVertexId)) throw new Error(`source vertex not found: ${args.sourceVertexId}`);
    if (!verts.find((v) => v.id === args.targetVertexId)) throw new Error(`target vertex not found: ${args.targetVertexId}`);
    const edgeId = randomUUID();
    (ctx.workingFlowData.edges as Array<unknown>).push({
      id: edgeId,
      source: args.sourceVertexId,
      sourceHandle: args.sourceOutput,
      target: args.targetVertexId,
      targetHandle: args.targetInput,
    });
    return { edgeId };
  },
};
