import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { COMPONENT_NODE_TYPE, InputTypeENUM } from '@kineticflux/shared-dto';
import type { ComponentManifestDTO, FlowGraph, FlowNode } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/index';
import { MANIFEST_BY_ID } from '../../flows/liveGraph.js';
import { type TierOfStep, tiersOfSteps } from '../tierAvailability.js';

const LLM_OUTPUT_HANDLE = 'llm';
const AGENT_COMPONENT_ID = 'kineticflux.agent';
const LLM_EXTRACT_COMPONENT_ID = 'kineticflux.llm-extract';

export interface StaticTierNeeds {
  tools: boolean;
  structuredOutput: boolean;
  vision: boolean;
}

type Need = 'tools' | 'structuredOutput' | 'vision';

export type TierValidationError =
  | { code: 'TIER_STATIC_CAPABILITY_MISS'; nodeId: string; tierKey: string; tierVersion: string; missing: Need[]; message: string }
  /** No version is published, or no model of it can be used here. A run would end at this step. */
  | { code: 'TIER_NOT_AVAILABLE'; nodeId: string; tierKey: string; tierVersion: string | null; message: string };

const NEED_LABELS: Record<Need, string> = {
  tools: 'tool calling',
  structuredOutput: 'structured output',
  vision: 'vision',
};

function buildStaticMissMessage(tierKey: string, version: string, missing: Need[]): string {
  const labels = missing.map((m) => NEED_LABELS[m]);
  return `${tierKey} ${version} can't serve this step — it requires ${labels.join(' + ')}. Choose a capable tier or switch this step to BYO.`;
}

/**
 * True when a single candidate's declared capabilities satisfy `needs`.
 * Mirrors runner's `candidateMeetsNeeds` (runner/src/engine/llm.ts) —
 * duplicated here per the brief rather than imported (svc never imports
 * runner's engine internals). `minContextTokens` is intentionally not
 * checked: prompt size is not statically knowable pre-run (Task 11/
 * TierLlmClient is the runtime backstop for that one).
 */
export function candidateMeetsStaticNeeds(cap: ModelCapabilityDTO, needs: StaticTierNeeds): boolean {
  if (needs.tools && !cap.supportsToolCalling) return false;
  if (needs.structuredOutput && !cap.supportsStructuredOutput) return false;
  if (needs.vision && !cap.supportsVision) return false;
  return true;
}

/** The need keys that are `true` on `needs`, in report order. Derived once and reused both for the early-exit check and the error's `missing` field. */
function neededLabels(needs: StaticTierNeeds): Need[] {
  const missing: Need[] = [];
  if (needs.tools) missing.push('tools');
  if (needs.structuredOutput) missing.push('structuredOutput');
  if (needs.vision) missing.push('vision');
  return missing;
}

/** Finds the (first) HANDLE input on `manifest` whose `accepts` names `acceptType`. */
function findHandleInputByAccepts(manifest: ComponentManifestDTO | undefined, acceptType: string): string | undefined {
  if (!manifest) return undefined;
  for (const input of manifest.inputs) {
    if (input.type !== InputTypeENUM.HANDLE) continue;
    const accepts = Array.isArray(input.accepts) ? input.accepts : [input.accepts];
    if (accepts.includes(acceptType)) return input.name;
  }
  return undefined;
}

/**
 * Forward-compatible, currently-inert check: no shipped component declares a
 * HANDLE input whose `accepts` names an image/vision type yet (verified
 * against ALL_MANIFESTS as of this writing — runtime vision detection is
 * `LlmMessage.images` (runner's `messagesCarryVision`, engine/llm.ts), which
 * has no static-graph equivalent to check here yet). This is therefore a
 * no-op today, same "scaffolding that activates the moment the field ships"
 * pattern as `graphHasKfTierLlmVertex` in runsEnqueue.service.ts. Scoped to
 * the llm node's DIRECT consumers only — same single-hop scope as the tools/
 * structuredOutput checks below — since there is no concrete image-carrying
 * component yet to validate a deeper subgraph walk against.
 */
function consumerHasWiredImageInput(graph: FlowGraph, consumer: FlowNode): boolean {
  const componentId = consumer.data?.['componentId'];
  if (typeof componentId !== 'string') return false;
  const manifest = MANIFEST_BY_ID.get(componentId);
  if (!manifest) return false;
  for (const input of manifest.inputs) {
    if (input.type !== InputTypeENUM.HANDLE) continue;
    const accepts = Array.isArray(input.accepts) ? input.accepts : [input.accepts];
    if (!accepts.some((a) => a.toLowerCase().includes('image'))) continue;
    if (graph.edges.some((e) => e.target === consumer.id && e.targetHandle === input.name)) return true;
  }
  return false;
}

/**
 * Traces the edges out of a KF_TIER `llm` vertex's `llm` output handle to its
 * DIRECT consumers and derives the statically-knowable capability needs:
 *  - an Agent consumer with a wired `tools` handle ⇒ tools
 *  - an llm-extract consumer with a schema value present ⇒ structuredOutput
 *    (schema is a required llm-extract input; presence is checked defensively
 *    rather than assumed, in case that ever changes)
 *  - a consumer with a wired image-typed handle input ⇒ vision (currently inert — see above)
 * Needs are unioned across every direct consumer, since the same KF_TIER
 * client handle can be shared by more than one downstream node and the
 * resolved tier must serve all of them.
 */
function deriveStaticNeedsForLlmVertex(graph: FlowGraph, llmNodeId: string, nodeById: ReadonlyMap<string, FlowNode>): StaticTierNeeds {
  const needs: StaticTierNeeds = { tools: false, structuredOutput: false, vision: false };

  for (const consumerEdge of graph.edges) {
    if (consumerEdge.source !== llmNodeId || consumerEdge.sourceHandle !== LLM_OUTPUT_HANDLE) continue;
    const consumer = nodeById.get(consumerEdge.target);
    if (!consumer || consumer.type !== COMPONENT_NODE_TYPE) continue;
    const consumerComponentId = consumer.data?.['componentId'];
    if (typeof consumerComponentId !== 'string') continue;

    if (consumerComponentId === AGENT_COMPONENT_ID) {
      const toolsInputName = findHandleInputByAccepts(MANIFEST_BY_ID.get(consumerComponentId), 'Tool[]');
      if (toolsInputName && graph.edges.some((e) => e.target === consumer.id && e.targetHandle === toolsInputName)) {
        needs.tools = true;
      }
    }

    if (consumerComponentId === LLM_EXTRACT_COMPONENT_ID) {
      const schemaValue = consumer.data?.['schema'];
      if (schemaValue != null && typeof schemaValue === 'object') needs.structuredOutput = true;
    }

    if (consumerHasWiredImageInput(graph, consumer)) needs.vision = true;
  }

  return needs;
}

/**
 * What keeps the steps with a capability tier from running, of what is known before a run: the tier cannot
 * be used at all, or none of its models that can be used does what the steps after it need. One model is
 * enough, as at run time (`TierResolutionService.resolveTier`): a strong first one with a weaker one behind
 * it is a normal tier, so the capability floor says too little here. A step with a connection of the
 * organization has no tier to check.
 */
export function validateStaticTierNeeds(graph: FlowGraph, tiers: readonly TierOfStep[]): TierValidationError[] {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n] as const));
  return tiers.flatMap(({ nodeId, pin, routing, usable, problem }): TierValidationError[] => {
    if (!routing || problem) return [{ code: 'TIER_NOT_AVAILABLE', nodeId, tierKey: pin.tierKey, tierVersion: routing?.version ?? pin.versionPin ?? null, message: problem ?? '' }];
    const needs = deriveStaticNeedsForLlmVertex(graph, nodeId, nodeById);
    if (usable.some(({ capabilities }) => candidateMeetsStaticNeeds(capabilities, needs))) return [];
    const missing = neededLabels(needs);
    return [{ code: 'TIER_STATIC_CAPABILITY_MISS', nodeId, tierKey: routing.tierKey, tierVersion: routing.version, missing, message: buildStaticMissMessage(routing.tierKey, routing.version, missing) }];
  });
}

@Injectable()
export class StaticNeedValidationService {
  /** For the publishing of a flow. `graph` as a run has it (`liveGraph`). */
  async validateForPublish(graph: FlowGraph, organizationId: string, em: EntityManager): Promise<TierValidationError[]> {
    return validateStaticTierNeeds(graph, await tiersOfSteps(em, organizationId, graph));
  }
}
