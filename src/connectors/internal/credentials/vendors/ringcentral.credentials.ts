import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * RingCentral OAuth2 (authType=RINGCENTRAL_OAUTH2). Four-field envelope:
 * environment ('sandbox'|'production'), accountId, and extensionId are non-secret
 * (live on instance.metadata, discovered via /restapi/v1.0/account/~/extension/~
 * immediately after the OAuth callback); accessToken lives in Vault via SecretRef.
 * Access tokens expire in ~1 hour.
 * v1 deferred-refresh: stale token forces re-connect via the OAuth modal.
 *
 * `refreshToken` STAYS IN SVC (Vault) — it is never forwarded to the runner or to
 * on-prem agents. Under v1 deferred-refresh NOTHING consumes it (neither svc nor the
 * runner), so forwarding a ~7-day rolling credential was pure exposure
 * (SVC-SEC-190 / RUN-SEC-071). It remains Vault-side for the v2 refresh path. Same
 * withhold bar as AdRoll (the matched deferred-refresh control).
 */
export interface ResolvedRingcentralOAuth2Credentials {
  readonly environment: 'sandbox' | 'production';
  readonly accountId: string;
  readonly extensionId: string;
  readonly accessToken: string;
}

/**
 * RingCentral OAuth2 (authorization-code) materialiser.
 *
 * environment ('sandbox'|'production'), accountId, and extensionId are non-secret
 * → live on instance.metadata (written by the OAuth callback after calling
 * GET /restapi/v1.0/account/~/extension/~).
 * accessToken and refreshToken (both type=password) live in Vault.
 * For authz-code: tokens pass through directly — NOT minted JIT.
 *
 * Merge defensively; Vault wins on any collision.
 */
function materialiseRingcentralOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedRingcentralOAuth2Credentials {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.environment !== 'string' || !['sandbox', 'production'].includes(merged.environment)) {
    throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing or invalid \`environment\` on metadata (must be "sandbox" or "production")`);
  }
  const environment = merged.environment as 'sandbox' | 'production';

  if (typeof merged.accountId !== 'string' || !merged.accountId) {
    throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing accountId on metadata`);
  }
  if (typeof merged.extensionId !== 'string' || !merged.extensionId) {
    throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing extensionId on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`RingCentral OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  // Validate the refresh token is present (confirms a complete OAuth handshake was
  // persisted) but do NOT forward it to the runner — see the withhold note on
  // ResolvedRingcentralOAuth2Credentials. It stays Vault-side for v2 refresh.
  if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
    throw new BadRequestException(`RingCentral OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
  }

  return {
    environment,
    accountId: merged.accountId,
    extensionId: merged.extensionId,
    accessToken: merged.accessToken,
  };
}

export const ringcentralEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2, creds: materialiseRingcentralOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
