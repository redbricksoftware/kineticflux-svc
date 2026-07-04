import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * Snowflake key-pair credentials (authType=SNOWFLAKE_KEYPAIR).
 * account/username/database/warehouse/schema/role are non-sensitive text
 * fields that live on instance.metadata. authMode is also non-sensitive (select).
 * privateKey is type=pem and lives in Vault via SecretRef.
 */
export interface ResolvedSnowflakeKeypairCredentials {
  readonly account: string;
  readonly username: string;
  readonly privateKey: string;
  readonly database: string;
  readonly warehouse: string;
  readonly schema: string;
  readonly role?: string;
}

/**
 * Snowflake username/password credentials (authType=SNOWFLAKE_PASSWORD).
 * Same metadata split as SNOWFLAKE_KEYPAIR but uses password (Vault) instead
 * of privateKey (Vault). authMode lives on metadata.
 */
export interface ResolvedSnowflakePasswordCredentials {
  readonly account: string;
  readonly username: string;
  readonly password: string;
  readonly database: string;
  readonly warehouse: string;
  readonly schema: string;
  readonly role?: string;
}

// ─── Snowflake materialisers ─────────────────────────────────────────────

function materialiseSnowflakeKeypair(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedSnowflakeKeypairCredentials {
  // account/username/database/warehouse/schema/role/authMode are type='text'|'select'
  // → instance.metadata. privateKey is type='pem' → Vault payload (parsed).
  // Merge defensively; Vault wins on any overlap.
  const schema = deps.connectorRegistry.tryGetSchema('snowflake');
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const requireField = (key: string) => requireFieldFromMerged(connectorInstanceId, schema!, merged, key);

  const account = requireField('account');
  const username = requireField('username');
  const privateKey = requireField('privateKey');
  const database = requireField('database');
  const warehouse = requireField('warehouse');
  const schemaName = requireField('schema');

  const result: ResolvedSnowflakeKeypairCredentials = {
    account,
    username,
    privateKey,
    database,
    warehouse,
    schema: schemaName,
  };

  if (typeof merged.role === 'string' && merged.role) {
    return { ...result, role: merged.role };
  }

  return result;
}

function materialiseSnowflakePassword(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedSnowflakePasswordCredentials {
  // account/username/database/warehouse/schema/role/authMode are type='text'|'select'
  // → instance.metadata. password is type='password' → Vault payload (parsed).
  // Merge defensively; Vault wins on any overlap.
  const schema = deps.connectorRegistry.tryGetSchema('snowflake');
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const requireField = (key: string) => requireFieldFromMerged(connectorInstanceId, schema!, merged, key);

  const account = requireField('account');
  const username = requireField('username');
  const password = requireField('password');
  const database = requireField('database');
  const warehouse = requireField('warehouse');
  const schemaName = requireField('schema');

  const result: ResolvedSnowflakePasswordCredentials = {
    account,
    username,
    password,
    database,
    warehouse,
    schema: schemaName,
  };

  if (typeof merged.role === 'string' && merged.role) {
    return { ...result, role: merged.role };
  }

  return result;
}

export const snowflakeEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR, creds: materialiseSnowflakeKeypair(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
  {
    authType: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD, creds: materialiseSnowflakePassword(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
