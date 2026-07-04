import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a MongoDB ConnectorInstance
 * (authType=MONGODB_CONNECTION_STRING).
 *
 * connectionString is the full MongoDB URI (e.g.
 * `mongodb+srv://user:pass@cluster.mongodb.net/mydb`), pulled from Vault.
 * database is an optional override from instance.metadata that replaces the
 * database segment of the URI when present.
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
export interface ResolvedMongoDbCredentials {
  readonly connectionString: string;
  readonly database?: string;
}

/**
 * Resolve MongoDB credentials (authType=MONGODB_CONNECTION_STRING).
 *
 * The credential schema stores `connectionString` as a password-typed field
 * (→ Vault JSON `{ connectionString: "..." }`). The optional `database`
 * override is text-typed (→ instance.metadata).
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
function materialiseMongoDb(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedMongoDbCredentials {
  const connectionString = parsed.connectionString;
  if (typeof connectionString !== 'string' || !connectionString) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing connectionString`);
  }
  const metadata = instance.metadata ?? {};
  const database = typeof metadata.database === 'string' && metadata.database ? metadata.database : undefined;
  return { connectionString, ...(database !== undefined ? { database } : {}) };
}

export const mongodbEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING, creds: materialiseMongoDb(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
