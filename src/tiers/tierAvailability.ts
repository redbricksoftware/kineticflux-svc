import { type EntityManager, In } from 'typeorm';
import { type FlowGraph, TierOrgConfig } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO, TierCandidateDTO } from '@kineticflux/shared-dto/tiers/index';
import { type RoutedCandidate, TierRouting } from './entities/tier-routing.entity.js';
import { hasPlatformKey, type ReadSetting } from './platformKeys.js';
import { type TierPin, tierPinsOf } from './tierPins.js';

/** A candidate with the capabilities that were checked when its tier-version was published. */
export type PublishedCandidate = TierCandidateDTO & { capabilities: ModelCapabilityDTO };

/** The published versions, the one that counts as the latest first. Two of the same moment have an order too. */
export const LATEST_FIRST = { publishedAt: 'DESC', id: 'DESC' } as const;

/** Every published version has these; publishing writes them. */
export const publishedCandidates = (routing: Pick<TierRouting, 'candidates'>): PublishedCandidate[] => routing.candidates.filter((candidate: RoutedCandidate): candidate is PublishedCandidate => candidate.capabilities !== undefined);

/** Empty allowlist = all providers eligible. Otherwise keep only enabled-provider candidates. */
export function filterCandidates<T extends { provider: string }>(candidates: T[], allowlist: readonly string[]): T[] {
  if (allowlist.length === 0) return candidates;
  const enabled = new Set(allowlist);
  return candidates.filter((c) => enabled.has(c.provider));
}

/** Those that a run of the organization can use now, in their order. */
export const usableCandidates = <T extends { provider: string }>(candidates: T[], allowlist: readonly string[], read?: ReadSetting): T[] => filterCandidates(candidates, allowlist).filter(({ provider }) => hasPlatformKey(provider, read));

export interface TierOfStep {
  nodeId: string;
  pin: TierPin;
  /** null: no such version is published. */
  routing: TierRouting | null;
  usable: PublishedCandidate[];
  /** Why a run could not use it, in words for the editor of the flow, without the names of vendors; null when it can. */
  problem: string | null;
}

const OTHERWISE = 'Choose another tier, or use a connection of your own (BYO).';

function problemOf(pin: TierPin, routing: TierRouting | null, usable: readonly unknown[], allowlist: readonly string[]): string | null {
  if (!routing) return `The tier ${pin.tierKey}${pin.versionPin ? ` ${pin.versionPin}` : ''} is not published. ${OTHERWISE}`;
  if (usable.length > 0) return null;
  const name = `The tier ${routing.tierKey} ${routing.version}`;
  return filterCandidates(routing.candidates, allowlist).length === 0
    ? `${name} has no model from a provider that this organization allows (Settings → Tier policy). ${OTHERWISE}`
    : `${name} cannot be used: this installation has no key for its models any more. Ask a platform administrator. ${OTHERWISE}`;
}

/**
 * The tier of each step that runs on one, and whether it can be used now. `graph` as a run has it
 * (`liveGraph`). Asks the database only when there is such a step, and nobody else.
 */
export async function tiersOfSteps(em: EntityManager, organizationId: string, graph: FlowGraph): Promise<TierOfStep[]> {
  const steps = tierPinsOf(graph);
  if (steps.length === 0) return [];
  const routings = await em.find(TierRouting, { where: { status: 'PUBLISHED', tierKey: In([...new Set(steps.map(({ pin }) => pin.tierKey))]) }, order: LATEST_FIRST });
  const config = await em.findOne(TierOrgConfig, { where: { organizationId } });
  const allowlist = config?.providerAllowlist ?? [];
  return steps.map(({ nodeId, pin }) => {
    const routing = routings.find((row) => row.tierKey === pin.tierKey && (pin.versionPin === undefined || row.version === pin.versionPin)) ?? null;
    const usable = routing ? usableCandidates(publishedCandidates(routing), allowlist) : [];
    return { nodeId, pin, routing, usable, problem: problemOf(pin, routing, usable, allowlist) };
  });
}
