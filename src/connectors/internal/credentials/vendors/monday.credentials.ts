import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * monday.com OAuth2 credentials (authType=MONDAY_OAUTH2). Single-field Vault
 * envelope — the access token is produced by the monday OAuth2 handshake and is
 * PERMANENT until the user uninstalls the app. There is NO refresh token
 * ("Our OAuth flow does not support refresh tokens",
 * https://developer.monday.com/apps/docs/oauth). Mirrors
 * MondayOAuth2CredentialsDTO in shared-dto.
 *
 * Because nothing expires, this materialiser is a pure read: no token service,
 * no expiry gate, no Vault write-back, and so none of the concurrent-rotation
 * hazards that gusto/square carry. `MondayTokenService` is deliberately absent
 * from `MaterialiserDeps` — only the OAuth callback needs it.
 *
 * Note the runner sends THIS token as `Authorization: Bearer <accessToken>`,
 * whereas monday's other arm (API_KEY, a personal API token) is sent raw. The
 * two are not interchangeable — see `runner/src/connectors/monday/_shared.ts`.
 */
export interface ResolvedMondayOAuth2Credentials {
  readonly accessToken: string;
}

function materialiseMondayOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedMondayOAuth2Credentials {
  // The accessToken lives entirely in Vault — produced by the monday OAuth2
  // handshake. accountId/accountName/userId/grantedScope are non-secret and
  // stay on instance.metadata; the runner does not need them (monday's API is
  // a single endpoint with no per-account host), so they are NOT forwarded.
  if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
    throw new BadRequestException(`Monday.com OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { accessToken: parsed.accessToken };
}

export const mondayEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2, creds: materialiseMondayOAuth2(ctx.connectorInstanceId, ctx.parsed) }),
  },
];
