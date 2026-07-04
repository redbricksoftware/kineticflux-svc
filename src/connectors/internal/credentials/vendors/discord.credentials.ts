import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Discord webhook credentials. The entire URL is the secret — the channel
 * token is embedded in the path — so webhookUrl lives in Vault rather than
 * split across metadata + Vault. Phase 3.
 */
export interface ResolvedDiscordWebhookCredentials {
  readonly webhookUrl: string;
}

function materialiseDiscordWebhook(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedDiscordWebhookCredentials {
  // webhookUrl is type='password' — the URL contains the channel token, so
  // the whole URL lands in Vault rather than being split across surfaces.
  const webhookUrl = parsed.webhookUrl;
  if (typeof webhookUrl !== 'string' || !webhookUrl) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing webhookUrl`);
  }
  return { webhookUrl };
}

export const discordEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.DISCORD_WEBHOOK,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.DISCORD_WEBHOOK, creds: materialiseDiscordWebhook(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
