import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Copper ConnectorInstance (authType=API_KEY,
 * vendor='copper'). apiKey is password-typed (Vault); email is text-typed
 * (non-secret, instance.metadata). Used as X-PW-UserEmail header by runner.
 */
export interface ResolvedCopperCredentials {
  readonly apiKey: string;
  readonly email: string;
}

function materialiseCopper(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedCopperCredentials {
  // apiKey is password-typed (Vault); email is text-typed (non-secret, metadata).
  // Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const apiKey = merged.apiKey;
  const email = merged.email;
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  if (typeof email !== 'string' || !email) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.email is missing or not a string`);
  }
  return { apiKey, email };
}

export const copperEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'copper',
    materialise: (ctx) => ({ vendor: 'copper', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseCopper(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
