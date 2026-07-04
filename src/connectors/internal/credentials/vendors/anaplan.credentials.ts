import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';
import { throwClassifiedMintError } from '../helpers.js';

/**
 * Anaplan Basic-auth JIT token minting. Two-field resolved envelope:
 *   - username   — Anaplan account email — non-secret → instance.metadata
 *   - accessToken — minted JIT via POST https://auth.anaplan.com/token/authenticate
 *                  with Authorization: Basic base64(username:password) — NOT persisted.
 *
 * Fixed hosts auth.anaplan.com + api.anaplan.com — NO SSRF guard needed.
 * Vault stores only `{ password }`. Instance metadata stores `{ username }`.
 * Runner sends: `Authorization: AnaplanAuthToken {accessToken}`.
 */
export interface ResolvedAnaplanBasicCredentials {
  readonly username: string;
  readonly accessToken: string;
}

/**
 * Anaplan Basic-auth JIT token minting materialiser.
 *
 * username is non-secret → instance.metadata.
 * password is type=password → Vault payload (parsed).
 * accessToken is minted JIT via POST to https://auth.anaplan.com/token/authenticate
 * using Authorization: Basic base64(username:password) — NEVER persisted in Vault.
 *
 * Fixed authentication endpoint: https://auth.anaplan.com/token/authenticate
 * Fixed API base: https://api.anaplan.com/2/0
 * NO SSRF guard needed — hosts are fixed to anaplan.com.
 *
 * SECURITY: password is passed directly to AnaplanTokenService.mintToken which
 * consumes it inline — it is never logged or included in error messages.
 */
async function materialiseAnaplanBasic(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedAnaplanBasicCredentials> {
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  if (typeof merged.username !== 'string' || !merged.username) {
    throw new BadRequestException(`Anaplan ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
  }
  if (typeof merged.password !== 'string' || !merged.password) {
    throw new BadRequestException(`Anaplan vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
  }

  // Mint a fresh AnaplanAuthToken JIT — tokens are short-lived.
  // Never persisted in Vault; generated on every resolve call.
  // SECURITY: password is passed directly to AnaplanTokenService.mintToken which
  // consumes it inline — it is never logged or included in error messages.
  let accessToken: string;
  try {
    accessToken = await deps.anaplanToken.mintToken(merged.username, merged.password);
  } catch (err) {
    throwClassifiedMintError('Anaplan', connectorInstanceId, err);
  }

  return {
    username: merged.username,
    accessToken,
  };
}

export const anaplanEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.ANAPLAN_BASIC,
    materialise: async (ctx) => ({ authType: ConnectorAuthTypeENUM.ANAPLAN_BASIC, creds: await materialiseAnaplanBasic(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];
