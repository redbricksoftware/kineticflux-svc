import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, RenewingMaterialiseContext } from '../context.js';
import { hasAppOf, refreshedAccessToken } from '../refreshedAccessToken.js';

/**
 * LinkedIn OAuth2 credentials (authType=LINKEDIN_OAUTH2). Two-field envelope:
 * personId is non-secret (LinkedIn member ID, stripped from urn:li:person: URN,
 * lives on instance.metadata from the /v2/userinfo endpoint post-token-exchange);
 * accessToken lives in Vault via SecretRef. Access tokens are ~60 days for
 * standard sign-in.
 *
 * `refreshToken` (issued only to partners that LinkedIn has approved) STAYS IN SVC (Vault): it is never
 * forwarded to the runner or to on-prem agents (SVC-SEC-190). svc renews the access token with it, see
 * refreshedAccessToken. Without one the sign-in ends with the access token: `signInEndsAt` on the metadata.
 * Mirrors LinkedinOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedLinkedinOAuth2Credentials {
  readonly personId: string;
  readonly accessToken: string;
}

async function materialiseLinkedinOAuth2(ctx: RenewingMaterialiseContext): Promise<ResolvedLinkedinOAuth2Credentials> {
  const { connectorInstanceId, instance, parsed } = ctx;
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
  return { personId: merged.personId, accessToken: hasRefreshToken(parsed) ? await refreshedAccessToken('linkedin', ctx) : merged.accessToken };
}

const hasRefreshToken = ({ refreshToken }: Record<string, unknown>): boolean => typeof refreshToken === 'string' && refreshToken !== '';

export const linkedinEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
    // No `refreshTokenDays`: it ends a year after the sign-in, and a renewal does not change that.
    renewsStoredToken: hasRefreshToken,
    hasApp: hasAppOf('linkedin'),
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2, creds: await materialiseLinkedinOAuth2(ctx) }),
  },
];
