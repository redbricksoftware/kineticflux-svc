import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * LinkedIn OAuth2 credentials (authType=LINKEDIN_OAUTH2). Two-field envelope:
 * personId is non-secret (LinkedIn member ID, stripped from urn:li:person: URN,
 * lives on instance.metadata from the /v2/userinfo endpoint post-token-exchange);
 * accessToken lives in Vault via SecretRef. Access tokens are ~60 days for
 * standard sign-in.
 *
 * `refreshToken` (issued only to MDP partners; standard sign-in issues none) STAYS
 * IN SVC (Vault) — it is never forwarded to the runner or to on-prem agents. Nothing
 * consumes it today (neither svc nor the runner), so forwarding it when present was
 * pure exposure (SVC-SEC-190 / RUN-SEC-071). It remains Vault-side for the v2 refresh
 * path. Same withhold bar as AdRoll (the matched deferred-refresh control).
 * Mirrors LinkedinOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedLinkedinOAuth2Credentials {
  readonly personId: string;
  readonly accessToken: string;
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
  // refreshToken is deliberately NOT read here: standard sign-in OAuth2 issues none,
  // and the MDP-partner token that may sit in Vault is never forwarded to the runner
  // — see the withhold note on ResolvedLinkedinOAuth2Credentials. No presence check
  // either, since its absence is the normal case.
  return {
    personId: merged.personId,
    accessToken: merged.accessToken,
  };
}

export const linkedinEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2, creds: materialiseLinkedinOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
