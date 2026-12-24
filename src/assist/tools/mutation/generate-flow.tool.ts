import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { newStepData } from '../shared/new-step.js';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { AssistToolDefinition, AssistToolWorkingFlowData } from '../types.js';
import { unknownComponentError } from './add-node.tool.js';
import { validateHandleConnection, ManifestForHandleCheck } from './handle-compat.js';
import { applySetField, dependenciesFirst, secretIdsIn } from './apply-set-field.js';
import { layoutFlow } from './auto-layout.js';
import { buildSetupChecklist, SetupChecklistItemSchema } from './setup-checklist.js';
import { scheduleSchema } from '../trigger/add-trigger.tool.js';
import { isTriggerComponentId, SCHEDULE_TRIGGER_COMPONENT_ID, TRIGGER_COMPONENT_IDS } from '../trigger/trigger-catalog.js';
import { detectCycles } from '../../../flows/services/flowGraph.validator.js';
import { isStepIdInput, rewriteRefsInConfigValue } from './rewrite-refs.js';
import { stampFlowReturnFields } from './dynamic-handles.js';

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
  // ASSIST-NOTES-1: DB-merged aiSystemPromptNotes for each DISTINCT component in
  // the applied plan (components without notes are omitted). The model receives
  // every placed component's authoritative setup instructions in the result of
  // the same call that built the flow — it never has to volunteer a separate
  // get_component_schema lookup to learn, e.g., that a webhook trigger's payload
  // shape is sender-determined and it should ask the user for a sample payload.
  componentNotes: z.array(z.object({ componentId: z.string(), aiSystemPromptNotes: z.string() })),
  // The minted ref→UUID map, so follow-up add_edge/set_field_value can target the
  // real vertex ids of the nodes this plan created instead of guessing aliases.
  refs: z.record(z.string(), z.string()),
});
type InputT = z.infer<typeof Input>;
type OutputT = z.infer<typeof Output>;

interface ComponentsLike {
  listManifests: () => Array<ManifestForHandleCheck & { componentId: string; version?: number }>;
}

interface ComponentAiMetadataLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

// Resolve DB-merged aiSystemPromptNotes for each DISTINCT component id (order
// preserved by first appearance), dropping components that have no notes. Never
// throws: the plan is already committed to the working graph by the time this
// runs, so an auxiliary metadata-read failure must degrade to an empty list
// rather than reject a call whose mutation already happened.
async function resolveComponentNotes(componentAiMetadata: unknown, componentIds: string[]): Promise<Array<{ componentId: string; aiSystemPromptNotes: string }>> {
  try {
    const distinct = [...new Set(componentIds)];
    const svc = componentAiMetadata as ComponentAiMetadataLike;
    const resolved = await Promise.all(distinct.map(async (componentId) => ({ componentId, notes: (await svc.resolveForComponent(componentId)).aiSystemPromptNotes })));
    return resolved.filter((r): r is { componentId: string; notes: string } => r.notes != null).map((r) => ({ componentId: r.componentId, aiSystemPromptNotes: r.notes }));
  } catch {
    return [];
  }
}

export const generateFlowTool: AssistToolDefinition<InputT, OutputT> = {
  name: AssistToolNameENUM.GENERATE_FLOW,
  description:
    'Build an ENTIRE flow in one call from a plan: nodes (each with a local `ref` alias, a componentId, and optional non-secret config) plus edges (by ref + handle). ' +
    'ONLY valid on an EMPTY flow. The plan MUST include exactly one supported trigger. Use local `ref`s (e.g. "trigger","n1") — the server assigns real ids. ' +
    'For a recurring/scheduled flow, use generic.schedule_trigger and put its cadence in `config` (frequency, atTime "HH:MM", timezone IANA, plus daysOfWeek/dayOfMonth/interval as relevant) — no secret needed; the schedule fires only after the flow is published. ' +
    'The two ends of a loop name each other by ref: core.loop has endVertexId, core.loop-end has loopId. ' +
    'NEVER put secret values in config — leave secret/connector inputs unset; the returned setupChecklist tells you which components still need credentials, which you then collect ONE AT A TIME via request_user_input (kind: secret / connectorInstance) and wire with set_field_value. ' +
    'On any validation error the whole plan is rejected and nothing is applied — fix the reported issues and call again. Prefer this over add_node/add_edge when building a new flow from a description. ' +
    'The result includes a `refs` map (your plan ref → the real vertex id) — use those ids for any follow-up add_edge/set_field_value.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: async (args, ctx) => {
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
      data: newStepData({ componentId: n.componentId, version: manifestById.get(n.componentId)?.version }),
    }));
    const scratchGraph: AssistToolWorkingFlowData = { nodes: scratchNodes, edges: [] };

    // 4d. Field config validation via applySetField (known components only).
    const secretIds = await secretIdsIn(
      args.nodes.flatMap((n) => Object.values(n.config ?? {})),
      ctx,
    );
    for (const n of args.nodes) {
      if (!knownRefs.has(n.ref)) continue;
      const id = refToId.get(n.ref)!;
      for (const [fieldName, value] of dependenciesFirst(n.config ?? {}, manifestById.get(n.componentId)!.inputs)) {
        try {
          // Rewrite plan `ref` aliases inside {{…}} templates to the minted
          // UUIDs (same refToId map used for edges) so inline templates resolve
          // to real node ids — not the dangling alias the validator rejects.
          let rewritten = rewriteRefsInConfigValue(value, refToId);
          if (isStepIdInput(n.componentId, fieldName)) {
            rewritten = refToId.get(value as string);
            if (rewritten === undefined) throw new Error(`"${fieldName}" must be the \`ref\` of another node of this plan; there is no ref ${JSON.stringify(value)}.`);
          }
          applySetField(scratchGraph, components, { vertexId: id, fieldName, value: rewritten }, secretIds);
        } catch (err) {
          errors.push(`node "${n.ref}" (${n.componentId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // The save leaves out a schedule that it cannot read, and the flow never fires (svc-015-07).
    for (const n of args.nodes) {
      if (n.componentId !== SCHEDULE_TRIGGER_COMPONENT_ID || !knownRefs.has(n.ref)) continue;
      const schedule = scheduleSchema.safeParse(scratchNodes.find((s) => s.id === refToId.get(n.ref))!.data);
      for (const issue of schedule.error?.issues ?? []) errors.push(`node "${n.ref}" (${n.componentId}): ${[...issue.path, issue.message].join(': ')}`);
    }

    // 4d-bis. Mirror the trigger's declared __outputs onto scratch flow_return
    // nodes' __fields so their dynamic per-field inbound handles resolve during
    // edge validation below (parity with computeFlowInterface / flowGraph.validator).
    stampFlowReturnFields(scratchNodes);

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
        const srcNode = scratchNodes.find((n) => n.id === refToId.get(e.sourceRef)!)!;
        const tgtNode = scratchNodes.find((n) => n.id === refToId.get(e.targetRef)!)!;
        validateHandleConnection(manifests, src.componentId, e.sourceOutput, tgt.componentId, e.targetInput, srcNode.data, tgtNode.data);
        scratchEdges.push({ id: uuidv7(), source: refToId.get(e.sourceRef)!, sourceHandle: e.sourceOutput, target: refToId.get(e.targetRef)!, targetHandle: e.targetInput });
      } catch (err) {
        errors.push(`edge ${e.sourceRef}.${e.sourceOutput} → ${e.targetRef}.${e.targetInput}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 4f. A cycle would fail the save of the whole flow, when the plan can no longer be sent again.
    const idToRef = new Map([...refToId].map(([ref, id]) => [id, ref]));
    for (const cycle of detectCycles({ nodes: scratchNodes, edges: scratchEdges })) {
      if (cycle.code !== 'CYCLE_DETECTED') continue;
      errors.push(`the edges between ${cycle.nodeIds.map((id) => `"${idToRef.get(id)}"`).join(', ')} form a cycle. A flow only goes forward: use core.loop for repeated steps, and set_error_policy for retries.`);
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
    const setupChecklist = buildSetupChecklist({ nodes: scratchNodes, edges: scratchEdges }, components);
    // 8. Notes delivery (ASSIST-NOTES-1): resolve DB-merged aiSystemPromptNotes
    // for the placed components AFTER the atomic commit, via a non-throwing
    // helper — the flow is already applied, so this read is strictly additive.
    const componentNotes = await resolveComponentNotes(
      ctx.services.componentAiMetadata,
      args.nodes.map((n) => n.componentId),
    );
    return { appliedVertexCount: scratchNodes.length, appliedEdgeCount: scratchEdges.length, setupChecklist, componentNotes, refs: Object.fromEntries(refToId) };
  },
};
