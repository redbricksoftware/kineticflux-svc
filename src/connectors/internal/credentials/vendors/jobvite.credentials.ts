import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Jobvite credential shape (authType=API_KEY). Both apiKey and apiSecret
 * are password-typed fields and live together in the Vault payload.
 */
export interface ResolvedJobviteCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

function materialiseJobvite(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedJobviteCredentials {
  const apiKey = parsed.apiKey;
  const apiSecret = parsed.apiSecret;
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  if (typeof apiSecret !== 'string' || !apiSecret) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiSecret`);
  }
  return { apiKey, apiSecret };
}

export const jobviteEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'jobvite',
    materialise: (ctx) => ({ vendor: 'jobvite', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseJobvite(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
