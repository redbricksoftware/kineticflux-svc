import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a Contentful ConnectorInstance (authType=API_KEY,
 * vendor='contentful'). accessToken is password-typed (Vault); spaceId is
 * text-typed (non-secret, instance.metadata). The runner uses the accessToken
 * as a Bearer Authorization header against the Contentful Content Delivery API.
 */
export interface ResolvedContentfulCredentials {
  readonly accessToken: string;
  readonly spaceId: string;
}

function materialiseContentful(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedContentfulCredentials {
  // accessToken is password-typed (Vault); spaceId is text-typed (non-secret, metadata).
  // Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  const accessToken = merged.accessToken;
  const spaceId = merged.spaceId;
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  if (typeof spaceId !== 'string' || !spaceId) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.spaceId is missing or not a string`);
  }
  return { accessToken, spaceId };
}

export const contentfulEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    vendor: 'contentful',
    materialise: (ctx) => ({ vendor: 'contentful', authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseContentful(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
