import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * Databricks PAT credentials (authType=DATABRICKS_PAT). Three-field envelope:
 * host and httpPath are non-sensitive text fields that live on instance.metadata.
 * token is the personal access token (type=password) and lives in Vault via SecretRef.
 */
export interface ResolvedDatabricksCredentials {
  readonly host: string;
  readonly token: string;
  readonly httpPath: string;
}

function materialiseDatabricks(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedDatabricksCredentials {
  // host and httpPath are type='text' → instance.metadata.
  // token is type='password' → Vault payload (parsed).
  // Merge defensively; Vault wins on any overlap.
  const schema = deps.connectorRegistry.tryGetSchema('databricks');
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const requireField = (key: string) => requireFieldFromMerged(connectorInstanceId, schema!, merged, key);

  return {
    host: requireField('host'),
    token: requireField('token'),
    httpPath: requireField('httpPath'),
  };
}

export const databricksEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.DATABRICKS_PAT,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.DATABRICKS_PAT, creds: materialiseDatabricks(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
