import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * SendGrid credentials. Single-field Bearer API key — the entire secret
 * lives in Vault as `apiKey`. Distinct envelope arm (SENDGRID_API_KEY)
 * rather than reusing API_KEY so future SendGrid-specific fields can extend
 * the shape without affecting unrelated API_KEY consumers. Phase 4.
 */
export interface ResolvedSendgridCredentials {
  readonly apiKey: string;
}

function materialiseSendgrid(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedSendgridCredentials {
  // apiKey is type='password' — the entire secret lives in Vault. No metadata
  // split needed; mirrors materialiseDiscordWebhook's pure-Vault pattern.
  const apiKey = parsed.apiKey;
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new BadRequestException(`SendGrid vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  return { apiKey };
}

export const sendgridEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SENDGRID_API_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SENDGRID_API_KEY, creds: materialiseSendgrid(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
