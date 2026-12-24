import { AgentSecretsRefusalENUM, AgentStatusENUM, OrgVaultStatusENUM, type FlowGraph } from '@kineticflux/shared-dto';
import { secretInputsOf, type SecretInput } from '@kineticflux/shared-dto/flow-graph/secretInputs';
import type { EntityManager } from 'typeorm';
import { liveGraph, MANIFEST_BY_ID } from '../flows/liveGraph.js';
import { isSecretId } from '../secretRefs/secretRefNames.js';

/** Why an agent does not get the secrets of a run. The message is for the app only: it has names in it. */
export interface AgentSecretsProblem {
  code: AgentSecretsRefusalENUM;
  message: string;
  secretRefId?: string;
}

/** The secrets that this graph uses, by the declaration of its components. */
export const secretsOf = (graph: FlowGraph): SecretInput[] => secretInputsOf(graph, MANIFEST_BY_ID);

/** Those that a run of this graph uses: the agent moves the steps to the live versions before it looks for them (D122). */
export const secretsOfRun = (graph: FlowGraph): SecretInput[] => secretsOf(liveGraph(graph).graph);

const stepName = (graph: FlowGraph, nodeId: string): string => {
  const label: unknown = graph.nodes.find((n) => n.id === nodeId)?.data?.label;
  return (typeof label === 'string' && label.trim()) || nodeId;
};

/**
 * Whether this agent may have every secret that the graph uses, right now. Null
 * when it may, and when the graph uses none. The one rule for the start of a run,
 * its claim and the delivery.
 *
 * `em` must be on the primary: a revoke, a lock or a switch that a person has just
 * used must count on every server at once.
 */
export async function agentSecretsProblem(em: Pick<EntityManager, 'query'>, organizationId: string, agentId: string, graph: FlowGraph): Promise<AgentSecretsProblem | null> {
  const inputs = secretsOfRun(graph);
  if (inputs.length === 0) return null;

  const [state]: Array<{ enabled: boolean; vault: OrgVaultStatusENUM | null; name: string | null; status: AgentStatusENUM | null; hasKey: boolean }> = await em.query(
    `SELECT o."agentSecretsEnabled" AS "enabled", v."status" AS "vault", a."name", a."status", a."publicKey" IS NOT NULL AS "hasKey"
       FROM "organizations" o
       LEFT JOIN "agents" a ON a."organizationId" = o."organizationId" AND a."agentId" = $2
       LEFT JOIN "organization_vaults" v ON v."organizationId" = o."organizationId"
      WHERE o."organizationId" = $1`,
    [organizationId, agentId],
  );
  if (!state?.enabled) {
    return { code: AgentSecretsRefusalENUM.AGENT_SECRETS_OFF, message: 'This flow uses saved secrets, and this organization does not send them to agents. An administrator can turn that on in the settings of the agents.' };
  }
  if (state.status !== AgentStatusENUM.ACTIVE || !state.hasKey) return notEnrolled(state.name);
  if (state.vault === OrgVaultStatusENUM.LOCKED) return VAULT_LOCKED_PROBLEM;

  const ids = [...new Set(inputs.map((i) => i.secretRefId).filter(isSecretId))];
  const rows: Array<{ secretRefId: string; name: string; allowed: boolean }> = await em.query(
    `SELECT "secretRefId", "name", "allowedOnAgents" AND "madeFor" IS NULL AS "allowed" FROM "secret_refs" WHERE "organizationId" = $1 AND "secretRefId" = ANY($2::uuid[]) AND "isActive"`,
    [organizationId, ids],
  );
  const byId = new Map(rows.map((r) => [r.secretRefId, r]));
  for (const { nodeId, secretRefId } of inputs) {
    const secret = byId.get(secretRefId.toLowerCase());
    if (!secret) {
      return { code: AgentSecretsRefusalENUM.SECRET_UNAVAILABLE, message: `Step ${stepName(graph, nodeId)} uses a secret that was deleted or turned off.`, ...(isSecretId(secretRefId) ? { secretRefId } : {}) };
    }
    if (!secret.allowed) return { code: AgentSecretsRefusalENUM.SECRET_NOT_ALLOWED, message: `Secret ${secret.name} is not allowed on agents. Ask someone who manages secrets.`, secretRefId };
  }
  return null;
}

export const notEnrolled = (name: string | null | undefined): AgentSecretsProblem => ({
  code: AgentSecretsRefusalENUM.AGENT_NOT_ENROLLED,
  message: `This flow uses saved secrets. Update agent ${name ?? '(deleted)'} and enrol it again.`,
});

export const VAULT_LOCKED_PROBLEM: AgentSecretsProblem = {
  code: AgentSecretsRefusalENUM.VAULT_LOCKED,
  message: 'The vault is locked. An administrator must unlock it before this flow can run.',
};
