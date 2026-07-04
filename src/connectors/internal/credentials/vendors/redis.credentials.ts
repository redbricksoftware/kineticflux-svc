import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { RedisConnectionCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/redis-connection-credentials.dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * Redis connection credentials. host/port/username/db/ssl are non-sensitive
 * (live on instance.metadata); password and optionally caCert are
 * type=password/pem and live in Vault.
 */
export interface ResolvedRedisConnectionCredentials {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly db: number;
  readonly ssl: boolean;
  readonly caCert?: string;
}

function materialiseRedisConnection(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedRedisConnectionCredentials {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const schema = deps.connectorRegistry.tryGetSchema('redis-streams');
  if (!schema) {
    throw new BadRequestException('No credential schema registered for vendor "redis-streams"');
  }

  const host = requireFieldFromMerged(connectorInstanceId, schema, merged, 'host');

  // port is stored as a string from the form; coerce to number.
  const portRaw = merged.port;
  const port = typeof portRaw === 'number' ? portRaw : parseInt(String(portRaw), 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: port must be a number between 1 and 65535`);
  }

  // username is optional (Redis 6+ ACL)
  const usernameRaw = merged.username;
  const username = typeof usernameRaw === 'string' && usernameRaw.trim() ? usernameRaw : undefined;

  // password is optional — stored in Vault (type=password)
  const passwordRaw = merged.password;
  const password = typeof passwordRaw === 'string' && passwordRaw ? passwordRaw : undefined;

  // db is stored as string from the form; coerce to number, default 0
  const dbRaw = merged.db;
  const db = typeof dbRaw === 'number' ? dbRaw : parseInt(typeof dbRaw === 'string' ? dbRaw : '0', 10);
  if (isNaN(db) || db < 0 || db > 15) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: db must be a number between 0 and 15`);
  }

  // ssl is stored as a string 'true'/'false' from the select field; coerce to boolean.
  const sslRaw = merged.ssl;
  const ssl = sslRaw === 'true' || sslRaw === true;

  // caCert is optional — only present for self-signed / private CA setups.
  const caCertRaw = merged.caCert;
  const caCert = typeof caCertRaw === 'string' && caCertRaw.trim() ? caCertRaw : undefined;

  return {
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    db,
    ssl,
    ...(caCert !== undefined ? { caCert } : {}),
  };
}

export const redisEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.REDIS_CONNECTION,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.REDIS_CONNECTION, creds: materialiseRedisConnection(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const redisValidationEntries: ValidationEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.REDIS_CONNECTION,
    dtoClass: RedisConnectionCredentialsDTO,
    label: 'Redis connection',
    // Opted out of the format role (SVC-QUAL-005): the DTO declares ssl as @IsBoolean,
    // but the redis-streams schema types it `select` and the schema gate requires select
    // values to be strings — the DTO can never pass when ssl is present (this entry's
    // presence in the old patch switch made ssl patches impossible). Host publicness is
    // enforced by enforceSchemaRegisteredUrlSsrfGuard (case 'redis-streams') on create
    // AND patch; presence/type by the schema gate.
    formatDto: null,
    postValidate: async (dto, ctx) => {
      const instance = dto as RedisConnectionCredentialsDTO;
      // SSRF guard: block loopback / RFC-1918 / link-local / metadata hosts (H1)
      await ctx.deps.ssrfGuard.enforceHostSsrfGuard(instance.host, 'Redis');
    },
  },
];
