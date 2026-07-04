import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Slack ConnectorInstance (authType=BOT_TOKEN).
 * Mirrors `SlackBotTokenCredentialsDTO` — the entire Vault payload is just
 * the bot token; no metadata.
 */
export interface ResolvedSlackCredentials {
  readonly botToken: string;
}

function materialiseSlack(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedSlackCredentials {
  const botToken = parsed.botToken;
  if (typeof botToken !== 'string' || !botToken) {
    throw new BadRequestException(`Slack vault secret for ConnectorInstance ${connectorInstanceId} is missing botToken`);
  }
  return { botToken };
}

export const slackEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.BOT_TOKEN,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.BOT_TOKEN, creds: materialiseSlack(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
