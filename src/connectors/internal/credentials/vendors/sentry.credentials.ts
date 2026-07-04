import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Sentry ConnectorInstance (authType=API_KEY,
 * vendor='sentry'). authToken is password-typed (Vault); organization is
 * text-typed (non-secret, instance.metadata). The runner uses authToken as
 * a Bearer Authorization header; organization scopes all API calls.
 */
export interface ResolvedSentryCredentials {
  readonly authToken: string;
  readonly organization: string;
}

function materialiseSentry(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSentryCredentials {
  // authToken is password-typed (Vault); organization is text-typed (non-secret, metadata).
  // Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const authToken = merged.authToken;
  const organization = merged.organization;
  if (typeof authToken !== 'string' || !authToken) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing authToken`);
  }
  if (typeof organization !== 'string' || !organization) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.organization is missing or not a string`);
  }
  return { authToken, organization };
}

export const sentryEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'sentry',
    materialise: (ctx) => ({ vendor: 'sentry', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseSentry(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
