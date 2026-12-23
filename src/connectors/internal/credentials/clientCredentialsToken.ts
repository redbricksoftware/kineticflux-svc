import type { ClientCredentialsVendor } from '../../services/clientCredentialsToken.service.js';
import type { RenewingMaterialiseContext, SecretOfInstance } from './context.js';
import { parseEpochMs, ReconnectException, throwClassifiedMintError, TOKEN_EXPIRY_SAFETY_MS } from './helpers.js';

export interface ClientCredentialsApp {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly actAs?: string;
}

/** The app and the address that a token is for. */
const accessTokenForOf = (app: ClientCredentialsApp): string => JSON.stringify([app.baseUrl, app.clientId, ...(app.actAs ? [app.actAs] : [])]);

/** Whether the stored token is for this app: its address and its ID can change without the secret. */
export const isTokenFor = (app: ClientCredentialsApp, { parsed }: SecretOfInstance): boolean => parsed.accessTokenFor === accessTokenForOf(app);

/** The credentials of the instance, or the request to enter them again: older connections have a pasted token instead. */
export function requireKeys<K extends string>(ctx: SecretOfInstance, label: string, keys: readonly K[], names: string): Record<K, string> {
  const merged: Record<string, unknown> = { ...(ctx.instance.metadata ?? {}), ...ctx.parsed };
  return Object.fromEntries(
    keys.map((key) => {
      const value = merged[key];
      if (typeof value !== 'string' || !value) {
        throw new ReconnectException(`${label} ConnectorInstance ${ctx.connectorInstanceId} has no ${key}. Reconnect it with ${names}.`, `Enter it again with ${names}.`);
      }
      return [key, value];
    }),
  ) as Record<K, string>;
}

/**
 * The access token for the customer's app, renewed before it ends. Help Scout and Zuora want a token to be
 * used until then, and Zuora counts the requests for new ones. So it is kept in the vault, beside the
 * secret, with the app and the address that it is for: those can change without the secret. (A changed secret
 * takes the expiry away, see withoutTokenExpiry in connectorInstance.service.)
 */
export async function clientCredentialsToken(vendor: ClientCredentialsVendor, label: string, ctx: RenewingMaterialiseContext, app: ClientCredentialsApp): Promise<{ accessToken: string; expiresAt: string }> {
  const { connectorInstanceId, instance, parsed, secretRef, deps } = ctx;
  const storedExpiry = parseEpochMs(parsed.accessTokenExpiresAt);
  if (typeof parsed.accessToken === 'string' && parsed.accessToken && isTokenFor(app, ctx) && storedExpiry !== undefined && Date.now() < storedExpiry - TOKEN_EXPIRY_SAFETY_MS) {
    return { accessToken: parsed.accessToken, expiresAt: new Date(storedExpiry).toISOString() };
  }

  const { accessToken, expiresAt } = await deps.clientCredentialsToken.mintToken(vendor, app.baseUrl, app.clientId, app.clientSecret, ...(app.actAs ? [app.actAs] : [])).catch((err: unknown) => throwClassifiedMintError(label, connectorInstanceId, err));
  const value = JSON.stringify({ ...parsed, accessToken, accessTokenFor: accessTokenForOf(app), accessTokenExpiresAt: expiresAt.getTime() });
  try {
    await deps.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value }, 'system-oauth-refresh');
  } catch (err) {
    // The token works all the same; the next run gets another one.
    deps.logger.warn(`${label} access token could not be stored for ConnectorInstance ${connectorInstanceId}: ${err instanceof Error ? err.name : 'unknown'}`);
  }
  return { accessToken, expiresAt: expiresAt.toISOString() };
}
