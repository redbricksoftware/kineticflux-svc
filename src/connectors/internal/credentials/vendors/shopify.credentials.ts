import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Shopify custom-app access token credentials (authType=SHOPIFY_ACCESS_TOKEN).
 * Two-field envelope: shop is non-secret (lives on instance.metadata); accessToken
 * is the Admin API token (lives in Vault via SecretRef).
 * Mirrors ShopifyAccessTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedShopifyAccessTokenCredentials {
  readonly shop: string;
  readonly accessToken: string;
  /** Of the Admin API, as the person chose it. Without it the runner takes its own. */
  readonly apiVersion?: string;
}

/**
 * Shopify OAuth2 credentials (authType=SHOPIFY_OAUTH2). Two-field envelope:
 * shop is non-secret (lives on instance.metadata, written at OAuth callback);
 * accessToken is the OAuth-minted permanent token (lives in Vault via SecretRef).
 * No refresh token — Shopify OAuth2 tokens are permanent until revoked.
 * Mirrors ShopifyOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedShopifyOAuth2Credentials {
  readonly shop: string;
  readonly accessToken: string;
  /** Of the Admin API, as the person chose it. Without it the runner takes its own. */
  readonly apiVersion?: string;
}

const chosenApiVersion = ({ apiVersion }: Record<string, unknown>): { apiVersion?: string } => (typeof apiVersion === 'string' && apiVersion.trim() ? { apiVersion: apiVersion.trim() } : {});

function materialiseShopifyAccessToken(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedShopifyAccessTokenCredentials {
  // shop is type=text → lives on instance.metadata (written at canvas form save).
  // accessToken is type=password → lives in Vault (parsed).
  // Merge defensively; Vault wins on any collision so a regression that
  // double-stores the token can't leak the metadata copy.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.shop !== 'string' || !merged.shop) {
    throw new BadRequestException(`Shopify ConnectorInstance ${connectorInstanceId} is missing shop on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Shopify access token vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { shop: merged.shop, accessToken: merged.accessToken, ...chosenApiVersion(merged) };
}

function materialiseShopifyOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedShopifyOAuth2Credentials {
  // shop is non-secret → lives on instance.metadata (written at OAuth callback).
  // accessToken is the OAuth-minted permanent token → Vault payload (parsed).
  // No refresh token — Shopify OAuth2 tokens are permanent until revoked.
  // Merge defensively; Vault wins on any collision.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
  if (typeof merged.shop !== 'string' || !merged.shop) {
    throw new BadRequestException(`Shopify OAuth2 ConnectorInstance ${connectorInstanceId} is missing shop on metadata`);
  }
  if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
    throw new BadRequestException(`Shopify OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
  }
  return { shop: merged.shop, accessToken: merged.accessToken, ...chosenApiVersion(merged) };
}

export const shopifyEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN, creds: materialiseShopifyAccessToken(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
  {
    authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2, creds: materialiseShopifyOAuth2(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
