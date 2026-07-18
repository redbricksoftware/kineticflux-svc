import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';
import { validateHandleConnection, ManifestForHandleCheck } from './handle-compat.js';
import { stampFlowReturnFields } from './dynamic-handles.js';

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
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Body is synchronous; wrapped in Promise.resolve().then(...) so throws
  // surface as rejected Promises (matching the handler contract) without a
  // no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const workingFlowData = ctx.workingFlowData!;
      const nodes = workingFlowData.nodes;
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
      // Tracker entry #16. Handle-type compatibility check also included
      // (tracker entry #21). Extracted to handle-compat.ts for reuse by
      // generate_flow and future tools.
      // Stamp the __fields mirror so a flow_return's declared per-field inbound
      // handles resolve (parity with computeFlowInterface / flowGraph.validator).
      stampFlowReturnFields(nodes);
      const manifests = (ctx.services.components as { listManifests: () => ManifestForHandleCheck[] }).listManifests();
      const sourceComponentId = (sourceNode.data as { componentId?: string }).componentId;
      const targetComponentId = (targetNode.data as { componentId?: string }).componentId;
      validateHandleConnection(manifests, sourceComponentId, args.sourceOutput, targetComponentId, args.targetInput, sourceNode.data, targetNode.data);

      // Reject duplicate edges keyed on the full quad
      // (source, sourceHandle, target, targetHandle).
      // Fan-in (different source into same target handle) is intentionally allowed
      // because the runner and web canvas do not enforce single-inbound for standard
      // inputs. TODO: revisit if runner cardinality rules are tightened — see
      // docs/superpowers/plans/2026-05-04-security-audit-followups.md.
      const edges = workingFlowData.edges;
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
      workingFlowData.edges.push(edge);
      return { edgeId };
    }),
};
