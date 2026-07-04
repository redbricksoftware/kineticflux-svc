import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * ZoomInfo PKI / JWT server-to-server authentication. Three-field envelope:
 *   - username  — ZoomInfo account username — non-secret → instance.metadata
 *   - clientId  — ZoomInfo API client ID — non-secret → instance.metadata
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Auth flow: RS256-signed client JWT → POST /authenticate → { jwt } access token (~60 min).
 * Fixed host api.zoominfo.com — NO SSRF guard needed.
 * Vault stores only `{ privateKey }`. Instance metadata stores `{ username, clientId }`.
 */
export interface ResolvedZoominfoPkiCredentials {
  readonly username: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * ZoomInfo PKI / JWT materialiser.
 *
 * username + clientId are non-secret → instance.metadata.
 * privateKey is type=pem → Vault payload (parsed).
 * accessToken is minted JIT via RS256 JWT → POST /authenticate — never persisted in Vault.
 *
 * Fixed authentication endpoint: https://api.zoominfo.com/authenticate
 * Fixed API base: https://api.zoominfo.com
 * NO SSRF guard needed — host is fixed to api.zoominfo.com.
 */
async function materialiseZoominfoPki(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedZoominfoPkiCredentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`ZoomInfo ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
  }
  if (typeof merged.clientId !== 'string' || !merged.clientId) {
    throw new BadRequestException(`ZoomInfo ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
  }
  if (typeof merged.privateKey !== 'string' || !merged.privateKey) {
    throw new BadRequestException(`ZoomInfo vault secret for ConnectorInstance ${connectorInstanceId} is missing privateKey`);
  }

  // Mint a fresh access token JIT via PKI / JWT authentication.
  // Never persisted in Vault; generated on every resolve call.
  // SECURITY: privateKey is passed directly to ZoominfoTokenService.mintToken which
  // consumes it via node:crypto — it is never logged or included in error messages.
  let accessToken: string;
  try {
    accessToken = await deps.zoominfoToken.mintToken(merged.username, merged.clientId, merged.privateKey);
  } catch (err) {
    throwClassifiedMintError('ZoomInfo', connectorInstanceId, err);
  }

  return {
    username: merged.username,
    clientId: merged.clientId,
    accessToken,
  };
}

export const zoominfoEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ZOOMINFO_PKI,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.ZOOMINFO_PKI, creds: await materialiseZoominfoPki(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
