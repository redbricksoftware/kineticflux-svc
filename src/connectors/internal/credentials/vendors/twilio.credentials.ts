import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Twilio credentials. accountSid is the public identifier (lives on
 * instance.metadata); authToken is the Vault-backed secret. The runner's
 * sms-send Twilio client Base64-encodes the pair for HTTP Basic at call
 * time. Phase 3 (standalone-component credential migration).
 */
export interface ResolvedTwilioCredentials {
  readonly accountSid: string;
  readonly authToken: string;
}

function materialiseTwilio(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedTwilioCredentials {
  // accountSid (text) lands in metadata; authToken (password) in Vault.
  // Merge defensively; Vault wins on any collision so a regression that
  // double-stores the token can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.accountSid !== 'string' || !merged.accountSid) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accountSid is missing or not a string`);
  }
  if (typeof merged.authToken !== 'string' || !merged.authToken) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing authToken`);
  }
  return { accountSid: merged.accountSid, authToken: merged.authToken };
}

export const twilioEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.TWILIO,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.TWILIO, creds: materialiseTwilio(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
