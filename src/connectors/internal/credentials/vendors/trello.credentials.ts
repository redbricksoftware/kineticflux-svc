import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Trello ConnectorInstance (authType=API_KEY,
 * vendor='trello'). Both apiKey and token are password-typed fields and live
 * in the Vault payload. The generic materialiseApiKey arm drops token;
 * materialiseTrello reads both.
 */
export interface ResolvedTrelloCredentials {
  readonly apiKey: string;
  readonly token: string;
}

function materialiseTrello(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedTrelloCredentials {
  // Both apiKey and token are password-typed (Vault). Generic arm drops token.
  const apiKey = parsed.apiKey;
  const token = parsed.token;
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  if (typeof token !== 'string' || !token) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
  }
  return { apiKey, token };
}

export const trelloEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'trello',
    materialise: (ctx) => ({ vendor: 'trello', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseTrello(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
