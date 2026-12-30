import { COMPONENT_NODE_TYPE, type FlowGraph, type FlowNode, ModelSourceENUM, TierKeyENUM } from '@kineticflux/shared-dto';
import { MANIFEST_BY_ID } from '../flows/liveGraph.js';

/** The `llm` component's manifest componentId, `${vendor}.${componentName}`. */
const LLM_COMPONENT_ID = 'kineticflux.llm';

/** The tier that a Language Model step names. Without a version it takes the latest one. */
export interface TierPin {
  tierKey: TierKeyENUM;
  versionPin?: string;
}

const TIER_KEYS: ReadonlySet<string> = new Set<string>(Object.values(TierKeyENUM));
const isTierKey = (value: string): value is TierKeyENUM => TIER_KEYS.has(value);

/** What the run fills in for a step of the live version that was saved without the field. */
function defaultModelSource(): unknown {
  const input = MANIFEST_BY_ID.get(LLM_COMPONENT_ID)?.inputs.find(({ name }) => name === 'modelSource');
  return input && 'value' in input ? input.value : undefined;
}

/**
 * Null for every step that does not run on a tier. Takes a step as a run has it (`liveGraph`): there, one
 * that was saved while the tiers were the default says so itself.
 *
 * `tier` is free text in a stored graph. One that is no tier is skipped: the check of the saved flow and
 * the runner refuse it (roulette 1-1b).
 */
export function tierPinOf(node: FlowNode): TierPin | null {
  if (node.type !== COMPONENT_NODE_TYPE || node.data?.['componentId'] !== LLM_COMPONENT_ID) return null;
  if ((node.data['modelSource'] ?? defaultModelSource()) !== ModelSourceENUM.KF_TIER) return null;

  const { tier, versionPin } = node.data as Record<string, unknown>;
  const hasTier = typeof tier === 'string' && tier !== '';
  if (hasTier && !isTierKey(tier)) return null;
  const tierKey = hasTier && isTierKey(tier) ? tier : TierKeyENUM.FOCUS;
  return typeof versionPin === 'string' && versionPin !== '' && versionPin !== 'latest' ? { tierKey, versionPin } : { tierKey };
}

export const tierPinsOf = (graph: FlowGraph): { nodeId: string; pin: TierPin }[] =>
  (graph.nodes ?? []).flatMap((node) => {
    const pin = tierPinOf(node);
    return pin ? [{ nodeId: node.id, pin }] : [];
  });
