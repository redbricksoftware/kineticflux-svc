import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';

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
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Body is synchronous; wrapped in Promise.resolve().then(...) so throws
  // surface as rejected Promises (matching the handler contract) without a
  // no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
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
      interface ManifestOutput {
        name: string;
        type?: string;
        handleType?: string;
      }
      interface ManifestInput {
        name: string;
        type?: string;
        accepts?: string | string[];
      }
      const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; inputs: ManifestInput[]; outputs: ManifestOutput[] }> }).listManifests();
      const sourceComponentId = (sourceNode.data as { componentId?: string }).componentId;
      const targetComponentId = (targetNode.data as { componentId?: string }).componentId;
      const sourceManifest = manifests.find((m) => m.componentId === sourceComponentId);
      const targetManifest = manifests.find((m) => m.componentId === targetComponentId);
      let sourceOutputDef: ManifestOutput | undefined;
      let targetInputDef: ManifestInput | undefined;
      if (sourceManifest) {
        sourceOutputDef = sourceManifest.outputs.find((o) => o.name === args.sourceOutput);
        if (!sourceOutputDef) {
          const validOutputs = sourceManifest.outputs.map((o) => o.name);
          throw new Error(`unknown output handle "${args.sourceOutput}" on component "${sourceComponentId}". Valid output handles: [${validOutputs.join(', ')}]`);
        }
      }
      if (targetManifest) {
        targetInputDef = targetManifest.inputs.find((i) => i.name === args.targetInput);
        if (!targetInputDef) {
          const validInputs = targetManifest.inputs.map((i) => i.name);
          throw new Error(`unknown input handle "${args.targetInput}" on component "${targetComponentId}". Valid input handles: [${validInputs.join(', ')}]`);
        }
      }

      // Handle-type compatibility. DATA outputs effectively emit 'json'
      // (per shared-dto DataOutputDTO comment) so they're compatible with any
      // HANDLE input that accepts 'json'. HANDLE outputs carry an explicit
      // handleType. A common model mistake is wiring webhook.body (json) into
      // s3.file (accepts: 'file') — that needs a Create File adapter in
      // between. Reject synchronously with a structured hint so the model can
      // self-correct on the next iteration. Tracker entry #21.
      if (sourceOutputDef && targetInputDef) {
        const sourceType = sourceOutputDef.handleType ?? (sourceOutputDef.type === 'DATA' ? 'json' : undefined);
        const accepts = targetInputDef.accepts;
        const acceptsList = typeof accepts === 'string' ? [accepts] : (accepts ?? []);
        if (sourceType && acceptsList.length > 0 && !acceptsList.includes(sourceType)) {
          const acceptsStr = acceptsList.join(', ');
          // Special-case the json → file mismatch since it's the one that
          // shows up in every webhook → S3/SFTP build attempt and has a
          // clear named bridge component.
          if (sourceType === 'json' && acceptsList.includes('file')) {
            throw new Error(
              `handle-type mismatch: source "${sourceComponentId}.${args.sourceOutput}" emits "json" but target "${targetComponentId}.${args.targetInput}" accepts [${acceptsStr}]. Insert a "kineticflux.create_file" vertex between them — it consumes "json" on its "data" input and emits "file" on its "file" output.`,
            );
          }
          throw new Error(
            `handle-type mismatch: source "${sourceComponentId}.${args.sourceOutput}" emits "${sourceType}" but target "${targetComponentId}.${args.targetInput}" accepts [${acceptsStr}]. Pick an output whose handleType is in [${acceptsStr}], or insert an adapter component.`,
          );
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
    }),
};
