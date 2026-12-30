import { ConflictException } from '@nestjs/common';
import { type EntityManager, type FindOptionsWhere, MoreThan } from 'typeorm';
import { AgentSecretsRefusalENUM, type FlowGraph, type FlowRun, type Organization } from '@kineticflux/shared-dto';
import { agentSecretsProblem } from '../../agents/agentSecretsPolicy.js';
import { liveGraph } from '../../flows/liveGraph.js';
import { tiersOfSteps } from '../../tiers/tierAvailability.js';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface RunRefusal {
  code: 'ORG_NOT_FOUND' | 'ORG_SUSPENDED' | 'VAULT_LOCKED' | 'TIER_NOT_AVAILABLE' | AgentSecretsRefusalENUM;
  message: string;
}

/**
 * ORG_SUSPENDED (svc-073-03, ruling D11): a suspended organization (`isActive`
 * false) starts no runs. People can still sign in, look around and pay, and runs
 * that already started go on to their end.
 */
export const ORG_SUSPENDED: RunRefusal = {
  code: 'ORG_SUSPENDED',
  message: 'This organization is suspended, so it cannot start runs. Its flows and data are kept. Contact support or an administrator to have it reactivated.',
};

/** The organization was deleted, perhaps while this run was being asked for. (svc-980-02) */
const ORG_NOT_FOUND: RunRefusal = { code: 'ORG_NOT_FOUND', message: 'This organization no longer exists, so it cannot start runs.' };

/**
 * The early answer, for a caller that already has the organization: it comes
 * before checks that would name another reason, or ask token-svc. `runRefusal`
 * is what holds, because it reads the primary.
 */
export function assertNotSuspended(org: Pick<Organization, 'isActive'>): void {
  if (org.isActive === false) throw new ConflictException(ORG_SUSPENDED);
}

/**
 * Whether the organization's state forbids starting a new run, whoever or
 * whatever asks for it. Every way to create a run ends in
 * `RunsEnqueueService.kickoffWithinTransaction`, which calls this with its own
 * EntityManager: the answer comes from the primary, not from a lagging replica.
 *
 * VAULT_LOCKED (ruling D14): refused when the graph names one of the
 * organization's secrets, or a connection that has one. Secret fields have
 * different names per component, so membership decides rather than the field
 * name. The lock itself is enforced where secrets are read; this only says so
 * before the first steps of a run that cannot finish have had their effect.
 *
 * TIER_NOT_AVAILABLE: a Language Model step runs on a capability tier that is not published, or that this
 * organization cannot use here (no key, or no allowed provider). Such a run would end at that step, after
 * the steps before it have had their effect.
 *
 * For a run on an on-prem agent also when the agent may not have the secrets of the
 * graph (D16): the codes of `AgentSecretsRefusalENUM`.
 */
export async function runRefusal(em: EntityManager, organizationId: string, graph: FlowGraph, agentId: string | null | undefined): Promise<RunRefusal | null> {
  const ids = [...new Set(JSON.stringify((graph.nodes ?? []).map((n) => n.data ?? null)).match(UUID_RE) ?? [])];
  const [state] = await em.query<Array<{ missing: boolean; suspended: boolean; needsLockedVault: boolean }>>(
    `SELECT NOT EXISTS (SELECT 1 FROM "organizations" WHERE "organizationId" = $1 AND "deletedDate" IS NULL) AS "missing",
            EXISTS (SELECT 1 FROM "organizations" WHERE "organizationId" = $1 AND NOT "isActive") AS "suspended",
            EXISTS (SELECT 1 FROM "organization_vaults" WHERE "organizationId" = $1 AND "status" = 'LOCKED')
        AND (EXISTS (SELECT 1 FROM "secret_refs" WHERE "organizationId" = $1 AND "secretRefId" = ANY($2::uuid[]))
          OR EXISTS (SELECT 1 FROM "connector_instances" WHERE "organizationId" = $1 AND "connectorInstanceId" = ANY($2::uuid[]) AND "secretRefId" IS NOT NULL)) AS "needsLockedVault"`,
    [organizationId, ids],
  );
  if (state.missing) return ORG_NOT_FOUND;
  if (state.suspended) return ORG_SUSPENDED;
  if (state.needsLockedVault) {
    return { code: 'VAULT_LOCKED', message: 'This flow uses secrets, and the organization vault is locked. Unlock the vault with the organization token or the recovery shares, then run it again.' };
  }
  const tier = (await tiersOfSteps(em, organizationId, liveGraph(graph).graph)).find((step) => step.problem !== null);
  if (tier?.problem) return { code: 'TIER_NOT_AVAILABLE', message: `Step ${tier.nodeId}: ${tier.problem}` };
  const problem = agentId ? await agentSecretsProblem(em, organizationId, agentId, graph) : null;
  return problem && { code: problem.code, message: problem.message };
}

/**
 * Narrows a search for QUEUED runs to the ones an agent may start: any run of an
 * active organization, and for a suspended one only a retry, because that run
 * has already begun and may finish.
 */
export function onlyClaimable(where: FindOptionsWhere<FlowRun>): FindOptionsWhere<FlowRun>[] {
  return [
    { ...where, attempt: MoreThan(1) },
    { ...where, organization: { isActive: true } },
  ];
}
