import { Injectable } from '@nestjs/common';
import { COMPONENT_NODE_TYPE, InputTypeENUM, ModelSourceENUM, TierKeyENUM } from '@kineticflux/shared-dto';
import type { ComponentManifestDTO, FlowGraph, FlowNode } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO, TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { candidateCapabilityKey, fetchCapabilitiesByCandidate } from './candidate-capabilities.util.js';

// Re-exported for back-compat: existing tests/consumers import this from here.
export { candidateCapabilityKey };

const MANIFEST_BY_ID: ReadonlyMap<string, ComponentManifestDTO> = new Map(ALL_MANIFESTS.map((m) => [m.componentId, m] as const));

/**
 * The `llm` component's manifest componentId is `${vendor}.${componentName}`
 * (see runner's manifestOf()) — duplicated locally rather than imported, same
 * "no shared well-known component id module" convention already established
 * by LLM_COMPONENT_ID in runsEnqueue.service.ts.
 */
const LLM_COMPONENT_ID = 'kineticflux.llm';
const LLM_OUTPUT_HANDLE = 'llm';
const AGENT_COMPONENT_ID = 'kineticflux.agent';
const LLM_EXTRACT_COMPONENT_ID = 'kineticflux.llm-extract';

export interface StaticTierNeeds {
  tools: boolean;
  structuredOutput: boolean;
  vision: boolean;
}

export interface TierValidationError {
  code: 'TIER_STATIC_CAPABILITY_MISS';
  vertexId: string;
  tierKey: string;
  tierVersion: string;
  missing: Array<'tools' | 'structuredOutput' | 'vision'>;
  message: string;
}

const NEED_LABELS: Record<TierValidationError['missing'][number], string> = {
  tools: 'tool calling',
  structuredOutput: 'structured output',
  vision: 'vision',
};

function buildStaticMissMessage(tierKey: string, version: string, missing: TierValidationError['missing']): string {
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

/**
 * True when AT LEAST ONE of `view`'s published candidates satisfies `needs`
 * — the build-time mirror of `TierResolutionService.resolveTier`'s runtime
 * gate (tier-resolution.service.ts:52-67), which filters a tier-version's
 * candidates down to whichever ones individually meet the request's needs
 * and only hard-fails when that surviving set is empty. It does NOT require
 * every candidate to meet the need.
 *
 * This is deliberately NOT a check against `view.capabilityFloor`: the floor
 * is only a minimum ADMISSION bar every candidate must clear to be published
 * (token-svc TierRoutingService.publish → capabilityMeetsFloor) — a tier can
 * validly publish with `capabilityFloor.requiresToolCalling === false` while
 * its primary candidate fully supports tool calling, and at run time
 * `resolveTier` succeeds off that one candidate. A floor-based check would
 * over-block that entirely normal "capable primary + weaker backup"
 * authoring pattern. A candidate with no entry in `capabilitiesByCandidate`
 * (capability lookup failed/unknown) counts as not meeting `needs` — we
 * cannot prove a candidate we couldn't resolve is viable.
 */
function anyCandidateMeetsNeeds(view: TierRoutingViewDTO, needs: StaticTierNeeds, capabilitiesByCandidate: ReadonlyMap<string, ModelCapabilityDTO>): boolean {
  return view.candidates.some((c) => {
    const cap = capabilitiesByCandidate.get(candidateCapabilityKey(c.provider, c.modelSlug));
    return cap !== undefined && candidateMeetsStaticNeeds(cap, needs);
  });
}

/** The need keys that are `true` on `needs`, in report order. Derived once and reused both for the early-exit check and the error's `missing` field. */
function neededLabels(needs: StaticTierNeeds): TierValidationError['missing'] {
  const missing: TierValidationError['missing'] = [];
  if (needs.tools) missing.push('tools');
  if (needs.structuredOutput) missing.push('structuredOutput');
  if (needs.vision) missing.push('vision');
  return missing;
}

interface KfTierPin {
  tierKey: TierKeyENUM;
  versionPin?: string;
}

/** The valid `TierKeyENUM` members, for runtime membership checks on free-form graph data. */
const TIER_KEYS: ReadonlySet<string> = new Set<string>(Object.values(TierKeyENUM));
function isTierKey(value: string): value is TierKeyENUM {
  return TIER_KEYS.has(value);
}

/** What the run fills in for an `llm` step that was saved without the field. */
function defaultModelSource(): unknown {
  const input = MANIFEST_BY_ID.get(LLM_COMPONENT_ID)?.inputs.find(({ name }) => name === 'modelSource');
  return input && 'value' in input ? input.value : undefined;
}

/**
 * Reads the Task-14 vertex-data contract off a node: `data.modelSource ===
 * 'KF_TIER'`, or absent when that is the default of the manifest, as at run time (svc-110-01), `data.tier` (TierKeyENUM string, default FOCUS), `data.versionPin`
 * (absent/empty/'latest' = unpinned). Returns null for anything that is not a
 * KF_TIER `llm` vertex (including BYO llm vertices, which have no tier to check).
 */
function extractKfTierPin(node: FlowNode): KfTierPin | null {
  if (node.type !== COMPONENT_NODE_TYPE) return null;
  if (node.data?.['componentId'] !== LLM_COMPONENT_ID) return null;
  if ((node.data['modelSource'] ?? defaultModelSource()) !== ModelSourceENUM.KF_TIER) return null;

  const rawTier = node.data['tier'];
  // `tier` is free-form persisted vertex data (a plain string, not an enum at
  // the storage layer). VALIDATE enum membership at this single boundary point
  // rather than blindly casting (roulette 1-1b, defense in depth): an absent/
  // empty tier is the FOCUS default (Task-14 contract), a real TierKeyENUM
  // member is used as-is, and a NON-empty non-member is a malformed vertex we
  // SKIP (return null) — the same "unrecognized enum ⇒ skip" idiom this function
  // already applies to componentId/modelSource above. Skipping is behaviour-
  // preserving vs. before (a bogus tier 404s at token-svc and is skipped anyway)
  // AND it stops a crafted `../`-bearing tier from ever reaching
  // TokenSvcClientService.resolveTierRouting, whose path interpolates the value.
  let tierKey: TierKeyENUM;
  if (typeof rawTier === 'string' && rawTier.length > 0) {
    if (!isTierKey(rawTier)) return null;
    tierKey = rawTier;
  } else {
    tierKey = TierKeyENUM.FOCUS;
  }

  const rawPin = node.data['versionPin'];
  const versionPin = typeof rawPin === 'string' && rawPin.length > 0 && rawPin !== 'latest' ? rawPin : undefined;

  return versionPin ? { tierKey, versionPin } : { tierKey };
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
 * For every distinct (tierKey, versionPin) pair a KF_TIER `llm` vertex in
 * `graph` references, exactly one lookup key. Used by `StaticNeedValidationService`
 * to fetch each referenced tier view exactly once.
 */
function collectDistinctKfTierPins(graph: FlowGraph): KfTierPin[] {
  const seen = new Set<string>();
  const pins: KfTierPin[] = [];
  for (const node of graph.nodes) {
    const pin = extractKfTierPin(node);
    if (!pin) continue;
    const key = `${pin.tierKey}::${pin.versionPin ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pins.push(pin);
  }
  return pins;
}

/**
 * Build/publish-time static-need validation (Flux Credits Workstream B,
 * Task 16). Pure function: for every `llm` vertex configured for a KF
 * capability tier, derives its statically-knowable downstream needs
 * (tools/structuredOutput/vision — see `deriveStaticNeedsForLlmVertex`) and
 * checks whether AT LEAST ONE candidate of the matching entry in `tierViews`
 * can serve them (`anyCandidateMeetsNeeds`), using `capabilitiesByCandidate`
 * (the caller's responsibility to fetch per candidate, mirroring
 * `TierResolutionService.resolveTier`'s own per-candidate capability read —
 * see `StaticNeedValidationService.validateForPublish`).
 *
 * A KF_TIER vertex with no matching entry in `tierViews` (tier not published,
 * or the caller didn't fetch it) is silently skipped — that is a DIFFERENT
 * failure mode (`TierNotPublishedError`, surfaced when the run actually tries
 * to resolve the tier) than a capability mismatch on an already-published
 * tier, which is this gate's only concern. A BYO `llm` vertex is always
 * skipped (`extractKfTierPin` returns null) — BYO has no tier to check.
 */
export function validateStaticTierNeeds(graph: FlowGraph, tierViews: readonly TierRoutingViewDTO[], capabilitiesByCandidate: ReadonlyMap<string, ModelCapabilityDTO>): TierValidationError[] {
  const errors: TierValidationError[] = [];
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n] as const));

  for (const node of graph.nodes) {
    const pin = extractKfTierPin(node);
    if (!pin) continue;

    const needs = deriveStaticNeedsForLlmVertex(graph, node.id, nodeById);
    const missing = neededLabels(needs);
    if (missing.length === 0) continue; // nothing statically knowable to check

    const view = tierViews.find((v) => v.tierKey === pin.tierKey && (!pin.versionPin || v.version === pin.versionPin));
    if (!view) continue;

    if (anyCandidateMeetsNeeds(view, needs, capabilitiesByCandidate)) continue;

    errors.push({
      code: 'TIER_STATIC_CAPABILITY_MISS',
      vertexId: node.id,
      tierKey: view.tierKey,
      tierVersion: view.version,
      missing,
      message: buildStaticMissMessage(view.tierKey, view.version, missing),
    });
  }

  return errors;
}

@Injectable()
export class StaticNeedValidationService {
  constructor(private readonly tokenSvc: TokenSvcClientService) {}

  /**
   * Fetches the published tier-routing view for every distinct (tierKey,
   * versionPin) referenced by a KF_TIER `llm` vertex in `graph` (one
   * `resolveTierRouting` call per distinct pair — the same read
   * `TierResolutionService.resolveTier` performs at run time), then the
   * declared capabilities of every distinct candidate across those views (one
   * `resolveModelCapabilities` call per distinct provider+modelSlug — again
   * mirroring `TierResolutionService.resolveTier`'s own per-candidate read),
   * then delegates to the pure `validateStaticTierNeeds`. Intended to be
   * called from the flow-publish validation path (`FlowService.validateGraphFull`).
   */
  async validateForPublish(graph: FlowGraph): Promise<TierValidationError[]> {
    const pins = collectDistinctKfTierPins(graph);
    if (pins.length === 0) return [];

    const resolvedViews = await Promise.all(pins.map((p) => this.tokenSvc.resolveTierRouting(p.tierKey, p.versionPin)));
    const views = resolvedViews.filter((v): v is TierRoutingViewDTO => v !== null);

    const capabilitiesByCandidate = await fetchCapabilitiesByCandidate(this.tokenSvc, views);

    return validateStaticTierNeeds(graph, views, capabilitiesByCandidate);
  }
}
