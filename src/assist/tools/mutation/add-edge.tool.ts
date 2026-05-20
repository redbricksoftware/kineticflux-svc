import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, uuidv7 } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types';
import { vertexIdString } from '../zod-helpers';

const Input = z
  .object({
    sourceVertexId: vertexIdString(),
    sourceOutput: z.string().min(1),
    targetVertexId: vertexIdString(),
    targetInput: z.string().min(1),
  })
  .strict();
const Output = z.object({ edgeId: z.string() });

export const addEdgeTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.ADD_EDGE,
  description: 'Connect a source vertex output to a target vertex input. Both vertices must already exist in the working flow.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    const nodes = ctx.workingFlowData.nodes;
    const sourceNode = nodes.find((n: FlowNode) => n.id === args.sourceVertexId);
    const targetNode = nodes.find((n: FlowNode) => n.id === args.targetVertexId);
    if (!sourceNode) throw new Error(`source vertex not found: ${args.sourceVertexId}`);
    if (!targetNode) throw new Error(`target vertex not found: ${args.targetVertexId}`);

    // Reject self-loops.
    if (args.sourceVertexId === args.targetVertexId) {
      throw new Error('self-loop rejected: source and target vertex must differ');
    }

    // Validate sourceOutput / targetInput against the component manifests so
    // the model gets an immediate structured error instead of a downstream
    // FlowGraph validator UNKNOWN_OUTPUT_HANDLE that aborts the whole turn.
    // Tracker entry #16.
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; inputs: Array<{ name: string }>; outputs: Array<{ name: string }> }> }).listManifests();
    const sourceComponentId = (sourceNode.data as { componentId?: string }).componentId;
    const targetComponentId = (targetNode.data as { componentId?: string }).componentId;
    const sourceManifest = manifests.find((m) => m.componentId === sourceComponentId);
    const targetManifest = manifests.find((m) => m.componentId === targetComponentId);
    if (sourceManifest) {
      const validOutputs = sourceManifest.outputs.map((o) => o.name);
      if (!validOutputs.includes(args.sourceOutput)) {
        throw new Error(`unknown output handle "${args.sourceOutput}" on component "${sourceComponentId}". Valid output handles: [${validOutputs.join(', ')}]`);
      }
    }
    if (targetManifest) {
      const validInputs = targetManifest.inputs.map((i) => i.name);
      if (!validInputs.includes(args.targetInput)) {
        throw new Error(`unknown input handle "${args.targetInput}" on component "${targetComponentId}". Valid input handles: [${validInputs.join(', ')}]`);
      }
    }

    // Reject duplicate edges keyed on the full quad
    // (source, sourceHandle, target, targetHandle).
    // Fan-in (different source into same target handle) is intentionally allowed
    // because the runner and web canvas do not enforce single-inbound for standard
    // inputs. TODO: revisit if runner cardinality rules are tightened — see
    // docs/superpowers/plans/2026-05-04-security-audit-followups.md.
    const edges = ctx.workingFlowData.edges;
    const isDuplicateQuad = edges.some((e: FlowEdge) => e.source === args.sourceVertexId && e.sourceHandle === args.sourceOutput && e.target === args.targetVertexId && e.targetHandle === args.targetInput);
    if (isDuplicateQuad) {
      throw new Error(`duplicate edge rejected: an edge from ${args.sourceVertexId}[${args.sourceOutput}] to ${args.targetVertexId}[${args.targetInput}] already exists`);
    }

    const edgeId = uuidv7();
    const edge: FlowEdge = {
      id: edgeId,
      source: args.sourceVertexId,
      sourceHandle: args.sourceOutput,
      target: args.targetVertexId,
      targetHandle: args.targetInput,
    };
    ctx.workingFlowData.edges.push(edge);
    return { edgeId };
  },
};
