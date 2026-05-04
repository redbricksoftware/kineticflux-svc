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

    // Reject self-loops.
    if (args.sourceVertexId === args.targetVertexId) {
      throw new Error('self-loop rejected: source and target vertex must differ');
    }

    // Reject duplicate edges keyed on the full quad
    // (sourceVertexId, sourceOutput, targetVertexId, targetInput).
    // Fan-in (different source into same target handle) is intentionally allowed
    // because the runner and web canvas do not enforce single-inbound for standard
    // inputs. TODO: revisit if runner cardinality rules are tightened — see
    // docs/superpowers/plans/2026-05-04-security-audit-followups.md.
    const edges = ctx.workingFlowData.edges as Array<{ source: string; sourceHandle: string; target: string; targetHandle: string }>;
    const isDuplicateQuad = edges.some(
      (e) =>
        e.source === args.sourceVertexId &&
        e.sourceHandle === args.sourceOutput &&
        e.target === args.targetVertexId &&
        e.targetHandle === args.targetInput,
    );
    if (isDuplicateQuad) {
      throw new Error(
        `duplicate edge rejected: an edge from ${args.sourceVertexId}[${args.sourceOutput}] to ${args.targetVertexId}[${args.targetInput}] already exists`,
      );
    }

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
