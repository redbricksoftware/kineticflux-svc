import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { PostgresCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/postgres-credentials.dto';
import { MysqlCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mysql-credentials.dto';
import { MssqlCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mssql-credentials.dto';
import type { MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';

/**
 * Postgres credentials. Six-field shape: host/port/database/username/ssl are
 * non-sensitive metadata; password is the single Vault-backed secret. port is
 * coerced to Number at materialise time (the form stores it as a string). ssl
 * stays as the schema literal ('require' | 'disable') and is coerced to the
 * pg client's `ssl` option by the consuming component. Phase 5 (Task 5.1).
 */
export interface ResolvedPostgresCredentials {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly ssl: 'require' | 'disable';
}

/**
 * MySQL credentials. Six-field shape identical to ResolvedPostgresCredentials
 * (host/port/database/username/password + ssl). Distinct envelope arm so the
 * runner dispatcher loads `mysql2` rather than `pg`. Phase 5 (Task 5.2).
 */
export interface ResolvedMysqlCredentials {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly ssl: 'require' | 'disable';
}

/**
 * SQL Server (mssql) credentials. Six-field shape — server/port/database/
 * username/encrypt live on instance.metadata; password is the single Vault
 * secret. Field naming follows mssql idiom (`server` rather than `host`) and
 * the encrypt toggle replaces the postgres/mysql `ssl` mode select because
 * mssql's TLS model is a boolean on the driver options bag. encrypt is
 * coerced to Boolean and port to Number at materialise time. Phase 5
 * (Task 5.3).
 */
export interface ResolvedMssqlCredentials {
  readonly server: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly encrypt: boolean;
}

// ─── Phase 5: database-class materialisers ───────────────────────────────

function materialisePostgres(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedPostgresCredentials {
  // host/port/database/username/ssl are non-sensitive — live on
  // instance.metadata. password is type='password' — lives in Vault. Merge
  // defensively; Vault wins on any (defensive) overlap. Mirrors
  // materialiseSmtp's pattern.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  return materialisePostgresLikeUserpass(connectorInstanceId, merged, 'Postgres');
}

function materialiseMysql(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedMysqlCredentials {
  // Identical field shape to materialisePostgres — single helper enforces
  // the host/port/database/username/password/ssl contract. The envelope arm
  // differs so the runner dispatcher picks mysql2 instead of pg.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  return materialisePostgresLikeUserpass(connectorInstanceId, merged, 'MySQL');
}

/**
 * Shared materialiser for postgres + mysql which share the six-field
 * host/port/database/username/password/ssl shape byte-for-byte. The vendor
 * argument only flavours error messages; the return type is satisfied by
 * both `ResolvedPostgresCredentials` and `ResolvedMysqlCredentials`.
 */
function materialisePostgresLikeUserpass(connectorInstanceId: string, merged: Record<string, unknown>, vendorLabel: 'Postgres' | 'MySQL'): ResolvedPostgresCredentials {
  if (typeof merged.host !== 'string' || !merged.host) {
    throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.host is missing or not a string`);
  }
  // port arrives as a string from the form ("5432", "3306") — coerce to Number.
  const rawPort = merged.port;
  const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.port is missing or not a valid port number`);
  }
  if (typeof merged.database !== 'string' || !merged.database) {
    throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.database is missing or not a string`);
  }
  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.username is missing or not a string`);
  }
  if (typeof merged.password !== 'string' || !merged.password) {
    throw new BadRequestException(`Vault secret for ${vendorLabel} ConnectorInstance ${connectorInstanceId} is missing password`);
  }
  if (merged.ssl !== 'require' && merged.ssl !== 'disable') {
    throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.ssl must be 'require' or 'disable'`);
  }
  return {
    host: merged.host,
    port,
    database: merged.database,
    username: merged.username,
    password: merged.password,
    ssl: merged.ssl,
  };
}

function materialiseMssql(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedMssqlCredentials {
  // server/port/database/username/encrypt are non-sensitive — live on
  // instance.metadata. password is type='password' — lives in Vault. Merge
  // defensively; Vault wins on any (defensive) overlap. Distinct from
  // postgres/mysql because the field is `server` not `host` and `encrypt`
  // (boolean string) replaces `ssl` (select).
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.server !== 'string' || !merged.server) {
    throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.server is missing or not a string`);
  }
  const rawPort = merged.port;
  const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.port is missing or not a valid port number`);
  }
  if (typeof merged.database !== 'string' || !merged.database) {
    throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.database is missing or not a string`);
  }
  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.username is missing or not a string`);
  }
  if (typeof merged.password !== 'string' || !merged.password) {
    throw new BadRequestException(`Vault secret for SQL Server ConnectorInstance ${connectorInstanceId} is missing password`);
  }
  // encrypt arrives as the string "true"/"false" from the form — coerce to Boolean.
  const rawEncrypt = merged.encrypt;
  let encrypt: boolean;
  if (typeof rawEncrypt === 'boolean') {
    encrypt = rawEncrypt;
  } else if (rawEncrypt === 'true') {
    encrypt = true;
  } else if (rawEncrypt === 'false') {
    encrypt = false;
  } else {
    throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.encrypt must be 'true' or 'false'`);
  }
  return {
    server: merged.server,
    port,
    database: merged.database,
    username: merged.username,
    password: merged.password,
    encrypt,
  };
}

export const sqlDatabasesEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS, creds: materialisePostgres(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.MYSQL_USERPASS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.MYSQL_USERPASS, creds: materialiseMysql(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.MSSQL_USERPASS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.MSSQL_USERPASS, creds: materialiseMssql(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];

export const sqlDatabasesValidationEntries: ValidationEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS,
    dtoClass: PostgresCredentialsDTO,
    label: 'Postgres',
    postValidate: async (dto, ctx) => {
      const instance = dto as PostgresCredentialsDTO;
      // SSRF guard: these connectors open a raw TCP socket to the supplied host,
      // so the loopback / RFC-1918 / link-local / metadata blocklist applies (R-1.4).
      await ctx.deps.ssrfGuard.enforceHostSsrfGuard(instance.host, 'Postgres');
    },
  },
  {
    authType: ConnectorAuthTypeENUM.MYSQL_USERPASS,
    dtoClass: MysqlCredentialsDTO,
    label: 'MySQL',
    postValidate: async (dto, ctx) => {
      const instance = dto as MysqlCredentialsDTO;
      await ctx.deps.ssrfGuard.enforceHostSsrfGuard(instance.host, 'MySQL');
    },
  },
  {
    authType: ConnectorAuthTypeENUM.MSSQL_USERPASS,
    dtoClass: MssqlCredentialsDTO,
    label: 'MSSQL',
    postValidate: async (dto, ctx) => {
      const instance = dto as MssqlCredentialsDTO;
      // MSSQL DTO names the host field `server`, not `host`.
      await ctx.deps.ssrfGuard.enforceHostSsrfGuard(instance.server, 'MSSQL');
    },
  },
];
