import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry } from '../context.js';

/**
 * Credential shape for a WooCommerce ConnectorInstance
 * (authType=WOOCOMMERCE_API_KEY).
 *
 * storeUrl comes from instance.metadata (text-typed, non-secret).
 * consumerKey and consumerSecret come from Vault (both password-typed).
 *
 * SSRF on storeUrl is enforced at svc validate time via
 * enforceSchemaRegisteredUrlSsrfGuard (case 'woocommerce'), every env. (S7 resolved.)
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
export interface ResolvedWoocommerceCredentials {
  readonly storeUrl: string;
  readonly consumerKey: string;
  readonly consumerSecret: string;
}

/**
 * Resolve WooCommerce credentials (authType=WOOCOMMERCE_API_KEY).
 *
 * The credential schema stores `consumerKey` and `consumerSecret` as
 * password-typed fields (→ Vault JSON `{ consumerKey, consumerSecret }`),
 * and `storeUrl` as a text-typed field (→ instance.metadata).
 *
 * storeUrl SSRF is enforced at svc validate time
 * (enforceSchemaRegisteredUrlSsrfGuard, case 'woocommerce', every env). (S7 resolved.)
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
function materialiseWoocommerce(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedWoocommerceCredentials {
  const consumerKey = parsed.consumerKey;
  const consumerSecret = parsed.consumerSecret;
  if (typeof consumerKey !== 'string' || !consumerKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing consumerKey`);
  }
  if (typeof consumerSecret !== 'string' || !consumerSecret) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing consumerSecret`);
  }
  const metadata = instance.metadata ?? {};
  const storeUrl = metadata.storeUrl;
  if (typeof storeUrl !== 'string' || !storeUrl) {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.storeUrl is missing or not a string`);
  }
  return { storeUrl, consumerKey, consumerSecret };
}

export const woocommerceEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY, creds: materialiseWoocommerce(ctx.connectorInstanceId, ctx.instance, ctx.parsed) }),
  },
];
