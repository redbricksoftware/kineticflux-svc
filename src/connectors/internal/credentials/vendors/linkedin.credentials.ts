import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * LinkedIn OAuth2 credentials (authType=LINKEDIN_OAUTH2). Three-field envelope:
 * personId is non-secret (LinkedIn member ID, stripped from urn:li:person: URN,
 * lives on instance.metadata from the /v2/userinfo endpoint post-token-exchange);
 * accessToken (and optional refreshToken for MDP partners) live in Vault via SecretRef.
 * Access tokens are ~60 days for standard sign-in; standard sign-in does NOT issue
 * refresh tokens. refreshToken is therefore optional.
 * Mirrors LinkedinOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedLinkedinOAuth2Credentials {
  readonly personId: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
}

function materialiseLinkedinOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedLinkedinOAuth2Credentials {
  // personId is non-secret → lives on instance.metadata (written by the OAuth callback
  // from the /v2/userinfo endpoint, urn:li:person: prefix stripped).
  // accessToken (and optional refreshToken for MDP partners) live in Vault.
  // Merge defensively; Vault wins on any collision so a regression that
  // double-stores a token can never leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.personId !== 'string' || !merged.personId) {
    throw new BadRequestException(`LinkedIn OAuth2 ConnectorInstance ${connectorInstanceId} is missing personId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`LinkedIn OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // refreshToken is optional — standard sign-in OAuth2 does not issue refresh tokens.
  // MDP partners may receive one; include it when present.
  const result: ResolvedLinkedinOAuth2Credentials = {
    personId: merged.personId,
    accessToken: merged.accessToken,
  };
  if (typeof merged.refreshToken === 'string' && merged.refreshToken) {
    return { ...result, refreshToken: merged.refreshToken };
  }
  return result;
}

export const linkedinEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2, creds: materialiseLinkedinOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
