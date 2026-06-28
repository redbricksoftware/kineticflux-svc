import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { AssistToolDefinition, AssistToolWorkingFlowData } from '../types.js';
import { unknownComponentError } from './add-node.tool.js';
import { validateHandleConnection, ManifestForHandleCheck } from './handle-compat.js';
import { applySetField } from './apply-set-field.js';
import { layoutFlow } from './auto-layout.js';
import { buildSetupChecklist, SetupChecklistItemSchema } from './setup-checklist.js';
import { isTriggerComponentId, TRIGGER_COMPONENT_IDS } from '../trigger/trigger-catalog.js';
import { rewriteRefsInConfigValue } from './rewrite-refs.js';
import { incomingEdgeForInput } from '../../../flows/services/edge-lookup.js';

const MAX_NODES = 40;
// svc-06-F5: cap edge count to prevent a pathological plan from spending
// disproportionate CPU on validateHandleConnection. A fully-connected DAG of
// MAX_NODES nodes has at most N*(N-1)/2 edges; cap at a round multiple of that.
const MAX_EDGES = MAX_NODES * MAX_NODES;

const PlanNode = z
  .object({
    ref: z.string().min(1),
    componentId: z.string().min(1),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const PlanEdge = z
  .object({
    sourceRef: z.string().min(1),
    sourceOutput: z.string().min(1),
    targetRef: z.string().min(1),
    targetInput: z.string().min(1),
  })
  .strict();
const Input = z
  .object({
    nodes: z.array(PlanNode).min(1),
    edges: z.array(PlanEdge),
  })
  .strict();
const Output = z.object({
  appliedVertexCount: z.number(),
  appliedEdgeCount: z.number(),
  setupChecklist: z.array(SetupChecklistItemSchema),
});
type InputT = z.infer<typeof Input>;
type OutputT = z.infer<typeof Output>;

interface ComponentsLike {
  listManifests: () => Array<ManifestForHandleCheck & { componentId: string }>;
}

export const generateFlowTool: AssistToolDefinition<InputT, OutputT> = {
  name: AssistToolNameENUM.GENERATE_FLOW,
  description:
    'Build an ENTIRE flow in one call from a plan: nodes (each with a local `ref` alias, a componentId, and optional non-secret config) plus edges (by ref + handle). ' +
    'ONLY valid on an EMPTY flow. The plan MUST include exactly one supported trigger. Use local `ref`s (e.g. "trigger","n1") — the server assigns real ids. ' +
    'For a recurring/scheduled flow, use generic.schedule_trigger and put its cadence in `config` (frequency, atTime "HH:MM", timezone IANA, plus daysOfWeek/dayOfMonth/interval as relevant) — no secret needed; the schedule fires only after the flow is published. ' +
    'NEVER put secret values in config — leave secret/connector inputs unset; the returned setupChecklist tells you which components still need credentials, which you then collect ONE AT A TIME via request_user_input (kind: secret / connectorInstance) and wire with set_field_value. ' +
    'On any validation error the whole plan is rejected and nothing is applied — fix the reported issues and call again. Prefer this over add_node/add_edge when building a new flow from a description.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const workingFlowData = ctx.workingFlowData!;
      // 1. Empty-flow guard (graceful decline — not a retryable validation error).
      if (workingFlowData.nodes.length > 0) {
        throw new Error('generate_flow needs an empty flow — this flow already has components. Add to it with add_node/add_edge, or ask the user to reset the flow to a blank canvas and I will generate the whole thing.');
      }
      // 2. Size guard.
      if (args.nodes.length > MAX_NODES) {
        throw new Error(`generate_flow plan has ${args.nodes.length} nodes (max ${MAX_NODES}). That's a large flow — build it in smaller pieces.`);
      }
      // svc-06-F5: cap edge count as well — an unbounded edge list (with bounded
      // nodes) is an asymmetric DoS vector since each edge runs validateHandleConnection.
      if (args.edges.length > MAX_EDGES) {
        throw new Error(`generate_flow plan has ${args.edges.length} edges (max ${MAX_EDGES}). Reduce the edge count.`);
      }

      const components = ctx.services.components as ComponentsLike;
      const manifests = components.listManifests();
      const manifestById = new Map(manifests.map((m) => [m.componentId, m]));

      // 3. Ref integrity (unique refs; edges resolve). Structural — fail fast.
      const refToId = new Map<string, string>();
      for (const n of args.nodes) {
        if (refToId.has(n.ref)) throw new Error(`duplicate node ref "${n.ref}" — each node needs a unique ref.`);
        refToId.set(n.ref, uuidv7());
      }
      for (const e of args.edges) {
        if (!refToId.has(e.sourceRef)) throw new Error(`edge references unknown sourceRef "${e.sourceRef}".`);
        if (!refToId.has(e.targetRef)) throw new Error(`edge references unknown targetRef "${e.targetRef}".`);
      }

      // 4. Collect all semantic errors at once.
      const errors: string[] = [];

      // 4a. Component existence.
      const knownRefs = new Set<string>();
      for (const n of args.nodes) {
        if (manifestById.has(n.componentId)) knownRefs.add(n.ref);
        else errors.push(unknownComponentError(n.componentId, manifests));
      }

      // 4b. Trigger rule — exactly one supported trigger.
      const triggerCount = args.nodes.filter((n) => isTriggerComponentId(n.componentId)).length;
      if (triggerCount === 0) {
        errors.push(
          `a flow needs exactly one trigger. Supported triggers: [${TRIGGER_COMPONENT_IDS.join(', ')}]. For a recurring/scheduled flow use generic.schedule_trigger with config like { frequency, atTime, timezone } (no secret; fires after publish).`,
        );
      } else if (triggerCount > 1) {
        errors.push(`a flow must have exactly one trigger, but the plan has ${triggerCount}. Remove the extras.`);
      }

      // 4c. Scratch graph (every node gets an id so edges resolve; field values live on node.data).
      const scratchNodes: FlowNode[] = args.nodes.map((n) => ({
        id: refToId.get(n.ref)!,
        type: COMPONENT_NODE_TYPE,
        position: { x: 0, y: 0 },
        data: { componentId: n.componentId },
      }));
      const scratchGraph: AssistToolWorkingFlowData = { nodes: scratchNodes, edges: [] };

      // 4d. Field config validation via applySetField (known components only).
      for (const n of args.nodes) {
        if (!knownRefs.has(n.ref)) continue;
        const id = refToId.get(n.ref)!;
        for (const [fieldName, value] of Object.entries(n.config ?? {})) {
          try {
            // Rewrite plan `ref` aliases inside {{…}} templates to the minted
            // UUIDs (same refToId map used for edges) so inline templates resolve
            // to real node ids — not the dangling alias the validator rejects.
            const rewritten = rewriteRefsInConfigValue(value, refToId);
            applySetField(scratchGraph, components, { vertexId: id, fieldName, value: rewritten });
          } catch (err) {
            errors.push(`node "${n.ref}" (${n.componentId}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // 4e. Edge handle validation (both endpoint components known).
      const scratchEdges: FlowEdge[] = [];
      for (const e of args.edges) {
        const src = args.nodes.find((n) => n.ref === e.sourceRef)!;
        const tgt = args.nodes.find((n) => n.ref === e.targetRef)!;
        if (!knownRefs.has(e.sourceRef) || !knownRefs.has(e.targetRef)) continue;
        if (e.sourceRef === e.targetRef) {
          errors.push(`self-loop rejected on ref "${e.sourceRef}".`);
          continue;
        }
        try {
          validateHandleConnection(manifests, src.componentId, e.sourceOutput, tgt.componentId, e.targetInput);
          scratchEdges.push({ id: uuidv7(), source: refToId.get(e.sourceRef)!, sourceHandle: e.sourceOutput, target: refToId.get(e.targetRef)!, targetHandle: e.targetInput });
        } catch (err) {
          errors.push(`edge ${e.sourceRef}.${e.sourceOutput} → ${e.targetRef}.${e.targetInput}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // 4f. Edge ↔ inline-template conflict. An edge into an input that also
      // carries an inline {{…}} template means the edge silently wins at run
      // time and the template is discarded — reject so the model uses one or the
      // other. (A plain inline value + an edge is fine: a default the edge
      // overrides is a legitimate pattern; only a live template is a trap.)
      for (const n of args.nodes) {
        if (!knownRefs.has(n.ref)) continue;
        const id = refToId.get(n.ref)!;
        const node = scratchNodes.find((s) => s.id === id)!;
        const data = node.data as Record<string, unknown>;
        for (const [fieldName, value] of Object.entries(data)) {
          if (fieldName === 'componentId') continue;
          if (typeof value !== 'string' || !value.includes('{{')) continue;
          if (incomingEdgeForInput(scratchEdges, id, fieldName)) {
            errors.push(`node "${n.ref}" (${n.componentId}): input "${fieldName}" is fed by an edge AND has an inline template — use one or the other (the edge would override the template at run time).`);
          }
        }
      }

      // 5. Any error → reject the WHOLE plan; nothing applied.
      if (errors.length > 0) {
        throw new Error(`generate_flow plan invalid — fix all of these and call again:\n${errors.map((e) => `- ${e}`).join('\n')}`);
      }

      // 6. Auto-layout, then commit atomically.
      layoutFlow(scratchNodes, scratchEdges);
      workingFlowData.nodes.push(...scratchNodes);
      workingFlowData.edges.push(...scratchEdges);

      // 7. Setup checklist for the guided credential pass.
      const setupChecklist = buildSetupChecklist(scratchNodes, components);
      return { appliedVertexCount: scratchNodes.length, appliedEdgeCount: scratchEdges.length, setupChecklist };
    }),
};
