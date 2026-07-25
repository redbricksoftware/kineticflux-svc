import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Splunk ConnectorInstance (authType=API_KEY,
 * vendor='splunk'). token is password-typed (Vault); baseUrl is text-typed
 * (non-secret, instance.metadata). baseUrl is a full URL incl. port
 * (e.g. https://x.splunkcloud.com:8089). SSRF guard runs at egress
 * (resolveCredentialsEnvelope → CredentialSsrfGuardService; CONNSAVE-SSRF).
 */
export interface ResolvedSplunkCredentials {
  readonly token: string;
  readonly baseUrl: string;
}

function materialiseSplunk(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSplunkCredentials {
  // token is password-typed (Vault); baseUrl is text-typed (non-secret, metadata).
  // baseUrl SSRF guard runs at egress (resolveCredentialsEnvelope →
  // CredentialSsrfGuardService; CONNSAVE-SSRF).
  // Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const token = merged.token;
  const baseUrl = merged.baseUrl;
  if (typeof token !== 'string' || !token) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
  }
  if (typeof baseUrl !== 'string' || !baseUrl) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.baseUrl is missing or not a string`);
  }
  return { token, baseUrl };
}

export const splunkEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'splunk',
    materialise: (ctx) => ({ vendor: 'splunk', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseSplunk(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
