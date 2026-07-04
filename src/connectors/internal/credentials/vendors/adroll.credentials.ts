import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * AdRoll (NextRoll) OAuth2 credential shape (authType=ADROLL_OAUTH2).
 *
 * advertisableEid is non-secret → lives on instance.metadata (discovered via
 * GET /api/v1/organization/get_advertisables immediately after the OAuth token
 * exchange). accessToken and refreshToken (type=password) live in Vault.
 *
 * Key quirk: every NextRoll API call also requires ?apikey={clientId}. The
 * clientId is stored in instance.metadata (non-secret) and is the platform
 * OAuth app's client_id (NOT the client_secret). The runner reads it from
 * instance.metadata and appends it to every request.
 *
 * Access tokens expire ~24 hours; refresh tokens ~1 year (rolling).
 * v1 deferred-refresh: stale token forces re-connect via OAuth modal.
 *
 * SECURITY (adroll-secrev P2): the ~1-year refresh token lives in Vault but is
 * deliberately NOT included in the runner-facing envelope — the runner never
 * refreshes in v1, so exporting it would only widen the blast radius of a runner
 * compromise. When token-refresh ships (v2) it stays svc-side behind a dedicated
 * endpoint.
 *
 * Resolved envelope:
 * `{ authType: 'ADROLL_OAUTH2', creds: { advertisableEid, accessToken } }`.
 */
export interface ResolvedAdrollOAuth2Credentials {
  readonly advertisableEid: string;
  readonly accessToken: string;
}

/**
 * Materialise AdRoll (NextRoll) OAuth2 credentials.
 *
 * advertisableEid is non-secret → lives on instance.metadata (written by the OAuth
 * callback after calling GET /api/v1/organization/get_advertisables). accessToken and
 * refreshToken (type=password) live in Vault. Merge defensively; Vault wins on any
 * collision so a regression that double-stores a token can never leak the metadata copy.
 *
 * Note: clientId (also stored in metadata as the ?apikey= param) is NOT included in the
 * resolved credentials envelope because the runner reads ADROLL_CLIENT_ID from the
 * platform env var directly. The metadata copy is only a convenience for UX display.
 */
function materialiseAdrollOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAdrollOAuth2Credentials {
  // metadata first, Vault overwrites on any collision (defense-in-depth).
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.advertisableEid !== 'string' || !merged.advertisableEid) {
    throw new BadRequestException(`AdRoll OAuth2 ConnectorInstance ${connectorInstanceId} is missing advertisableEid on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`AdRoll OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake
  // was persisted) but do NOT forward it to the runner — see the P2 note on
  // ResolvedAdrollOAuth2Credentials. It stays Vault-side for v2 refresh.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`AdRoll OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  return {
    advertisableEid: merged.advertisableEid,
    accessToken: merged.accessToken,
  };
}

export const adrollEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2, creds: materialiseAdrollOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
