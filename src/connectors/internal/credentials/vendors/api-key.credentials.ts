import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a vendor ConnectorInstance whose authType is API_KEY
 * (Stripe, HubSpot, Pipedrive, Calendly, …). Vendor-specific key-format
 * validation lives in the runner's `make<Vendor>Client(apiKey)` factory, not
 * here — see ApiKeyCredentialsDTO for the create-path contract.
 */
export interface ResolvedApiKeyCredentials {
  readonly apiKey: string;
}

function materialiseApiKey(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedApiKeyCredentials {
  const apiKey = parsed.apiKey;
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  return { apiKey };
}

export const apiKeyEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseApiKey(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
