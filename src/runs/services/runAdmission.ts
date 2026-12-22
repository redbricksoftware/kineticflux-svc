import type { EntityManager } from 'typeorm';
import type { FlowGraph } from '@kineticflux/shared-dto';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface RunRefusal {
  code: 'VAULT_LOCKED';
  message: string;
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
 */
export async function runRefusal(em: EntityManager, organizationId: string, graph: FlowGraph): Promise<RunRefusal | null> {
  const ids = [...new Set(JSON.stringify((graph.nodes ?? []).map((n) => n.data ?? null)).match(UUID_RE) ?? [])];
  const [state] = await em.query<Array<{ needsLockedVault: boolean }>>(
    `SELECT EXISTS (SELECT 1 FROM "organization_vaults" WHERE "organizationId" = $1 AND "status" = 'LOCKED')
        AND (EXISTS (SELECT 1 FROM "secret_refs" WHERE "organizationId" = $1 AND "secretRefId" = ANY($2::uuid[]))
          OR EXISTS (SELECT 1 FROM "connector_instances" WHERE "organizationId" = $1 AND "connectorInstanceId" = ANY($2::uuid[]) AND "secretRefId" IS NOT NULL)) AS "needsLockedVault"`,
    [organizationId, ids],
  );
  if (state.needsLockedVault) {
    return { code: 'VAULT_LOCKED', message: 'This flow uses secrets, and the organization vault is locked. Unlock the vault with the organization token or the recovery shares, then run it again.' };
  }
  return null;
}
