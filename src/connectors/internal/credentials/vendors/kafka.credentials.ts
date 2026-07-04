import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * Kafka SASL credentials. brokers, saslMechanism, username, and ssl are
 * non-sensitive (live on instance.metadata); password and optionally caCert
 * are type=password/pem and live in Vault.
 */
export interface ResolvedKafkaSaslCredentials {
  readonly brokers: string;
  readonly saslMechanism: 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512';
  readonly username: string;
  readonly password: string;
  readonly ssl: boolean;
  readonly caCert?: string;
}

function materialiseKafkaSasl(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedKafkaSaslCredentials {
  // brokers, saslMechanism, username, ssl are type=text/select (instance.metadata);
  // password is type=password (Vault); caCert is type=pem (Vault, optional).
  // Merge defensively; Vault wins on any collision so a regression that
  // double-stores a secret can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const schema = deps.connectorRegistry.tryGetSchema('kafka');
  if (!schema) {
    throw new BadRequestException('No credential schema registered for vendor "kafka"');
  }

  const brokers = requireFieldFromMerged(connectorInstanceId, schema, merged, 'brokers');
  const saslMechanism = requireFieldFromMerged(connectorInstanceId, schema, merged, 'saslMechanism');
  const username = requireFieldFromMerged(connectorInstanceId, schema, merged, 'username');
  const password = requireFieldFromMerged(connectorInstanceId, schema, merged, 'password');

  if (!['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'].includes(saslMechanism)) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: saslMechanism '${saslMechanism}' is not a valid value`);
  }

  // ssl is stored as a string 'true'/'false' from the select field; coerce to boolean.
  const sslRaw = merged.ssl;
  const ssl = sslRaw === 'true' || sslRaw === true;

  // caCert is optional — only present for self-signed / private CA clusters.
  const caCertRaw = merged.caCert;
  const caCert = typeof caCertRaw === 'string' && caCertRaw.trim() ? caCertRaw : undefined;

  return {
    brokers,
    saslMechanism: saslMechanism as 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512',
    username,
    password,
    ssl,
    ...(caCert !== undefined ? { caCert } : {}),
  };
}

export const kafkaEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.KAFKA_SASL,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.KAFKA_SASL, creds: materialiseKafkaSasl(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
