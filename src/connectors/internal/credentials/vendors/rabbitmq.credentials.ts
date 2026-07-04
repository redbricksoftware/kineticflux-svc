import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { RabbitMqUserpassCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/rabbitmq-userpass-credentials.dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * RabbitMQ userpass credentials. host/port/username/vhost/ssl are non-sensitive
 * (live on instance.metadata); password and optionally caCert are
 * type=password/pem and live in Vault.
 */
export interface ResolvedRabbitMqUserpassCredentials {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly vhost: string;
  readonly ssl: boolean;
  readonly caCert?: string;
}

function materialiseRabbitMqUserpass(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedRabbitMqUserpassCredentials {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const schema = deps.connectorRegistry.tryGetSchema('rabbitmq');
  if (!schema) {
    throw new BadRequestException('No credential schema registered for vendor "rabbitmq"');
  }

  const host = requireFieldFromMerged(connectorInstanceId, schema, merged, 'host');
  const username = requireFieldFromMerged(connectorInstanceId, schema, merged, 'username');
  const password = requireFieldFromMerged(connectorInstanceId, schema, merged, 'password');
  const vhost = requireFieldFromMerged(connectorInstanceId, schema, merged, 'vhost');

  // port is stored as a string from the form; coerce to number.
  const portRaw = merged.port;
  const port = typeof portRaw === 'number' ? portRaw : parseInt(String(portRaw), 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: port must be a number between 1 and 65535`);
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
    username,
    password,
    vhost,
    ssl,
    ...(caCert !== undefined ? { caCert } : {}),
  };
}

export const rabbitmqEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.RABBITMQ_USERPASS,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.RABBITMQ_USERPASS, creds: materialiseRabbitMqUserpass(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const rabbitmqValidationEntries: ValidationEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.RABBITMQ_USERPASS,
    dtoClass: RabbitMqUserpassCredentialsDTO,
    label: 'RabbitMQ',
    // Opted out of the format role (SVC-QUAL-005): the DTO declares ssl as @IsBoolean,
    // but the rabbitmq schema types it `select` and the schema gate requires select
    // values to be strings — the DTO can never pass when ssl is present (this entry's
    // presence in the old patch switch made ssl patches impossible). Host publicness is
    // enforced by enforceSchemaRegisteredUrlSsrfGuard (case 'rabbitmq') on create AND
    // patch; presence/type by the schema gate.
    formatDto: null,
    postValidate: async (dto, ctx) => {
      const instance = dto as RabbitMqUserpassCredentialsDTO;
      // SSRF guard: block loopback / RFC-1918 / link-local / metadata hosts (H2)
      await ctx.deps.ssrfGuard.enforceHostSsrfGuard(instance.host, 'RabbitMQ');
    },
  },
];
