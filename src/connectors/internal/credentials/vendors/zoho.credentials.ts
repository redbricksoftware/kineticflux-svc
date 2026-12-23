import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { ZohoTokenService } from '../../../services/zohoToken.service.js';
import { readMetadataString, requireFieldFromMerged, throwClassifiedMintError } from '../helpers.js';
import type { MaterialiserDeps, MaterialiserEntry } from '../context.js';

/**
 * Credential shape for Zoho CRM / Books / Desk ConnectorInstances
 * (authType=API_KEY, vendor='zoho-crm'|'zoho-books'|'zoho-desk').
 *
 * `accessToken`  — short-lived bearer token minted JIT by svc via the
 *                  Self-Client refresh-token grant. Valid ~1h; cached in Redis.
 *                  The runner uses it directly — it never sees the refresh token.
 * `apiDomain`    — optional per-account Zoho API base domain returned by the
 *                  token endpoint (e.g. "https://www.zohoapis.com"). When present
 *                  the runner's client factory uses it instead of the default host.
 *
 * Additional context fields per vendor:
 *   zoho-books:  `organizationId` — Zoho Books org ID, sent as `organization_id`
 *                query param on every API call (non-secret, from metadata).
 *   zoho-desk:   `orgId`     — Zoho Desk org ID, sent as `orgId` header (non-secret).
 *                `baseUrl`   — full Desk API URL (https://desk.zoho.eu/api/v1), derived
 *                              from the closed dataCenter enum; svc builds it.
 */
export interface ResolvedZohoCredentials {
  readonly accessToken: string;
  readonly apiDomain?: string;
  /** zoho-books only */
  readonly organizationId?: string;
  /**
   * zoho-books: https://www.zohoapis.{dc}/books/v3, derived by svc from the
   *   closed dataCenter enum. Runner client uses this as the API base URL
   *   (overridden by apiDomain when present).
   * zoho-desk:  such as https://desk.zoho.eu/api/v1, derived by svc from the closed
   *   dataCenter enum.
   */
  readonly baseUrl?: string;
  /** zoho-desk only */
  readonly orgId?: string;
}

/**
 * Materialise Zoho CRM / Books / Desk credentials (authType=API_KEY).
 *
 * Schema split:
 *   Vault (password-typed): refreshToken, clientSecret
 *   Metadata (text-typed):  clientId, dataCenter, organizationId (Books),
 *                            orgId (Desk)
 *
 * svc mints (or returns a cached) short-lived accessToken via the Self-Client
 * refresh-token grant. The accessToken + optional apiDomain are returned to
 * the runner; refreshToken and clientSecret stay in Vault forever.
 *
 * For zoho-desk: `baseUrl` is derived from the closed dataCenter enum
 * (such as desk.zoho.eu/api/v1) so the runner never needs to know the DC — it just
 * uses the pre-computed URL.
 */
async function materialiseZoho(vendor: 'zoho-crm' | 'zoho-books' | 'zoho-desk', connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): Promise<ResolvedZohoCredentials> {
  const schema = deps.connectorRegistry.tryGetSchema(vendor);
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  const clientId = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'clientId');
  const clientSecret = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'clientSecret');
  const refreshToken = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'refreshToken');
  const dataCenter = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'dataCenter');

  // Mint (or retrieve cached) short-lived Zoho access token.
  let accessToken: string;
  let apiDomain: string | undefined;
  try {
    ({ accessToken, apiDomain } = await deps.zohoToken.mintAndCache(connectorInstanceId, clientId, clientSecret, refreshToken, dataCenter));
  } catch (err) {
    throwClassifiedMintError('Zoho', connectorInstanceId, err);
  }

  // Closed dataCenter→TLD map — the same set used by ZohoTokenService.
  // Keys are the valid `dataCenter` credential field values.
  const DC_HOSTS: Readonly<Record<string, string>> = ZohoTokenService.DATA_CENTER_HOSTS;

  // Vendor-specific non-secret context fields (from metadata).
  if (vendor === 'zoho-books') {
    const organizationId = readMetadataString(instance.metadata, 'organizationId');
    if (!organizationId) {
      throw new BadRequestException(`Zoho Books ConnectorInstance ${connectorInstanceId} is missing organizationId on metadata`);
    }
    // Derive baseUrl from the closed dataCenter enum — NOT from user-supplied text.
    // Runner uses baseUrl directly; apiDomain (if present) overrides it client-side.
    const booksDcHost = DC_HOSTS[dataCenter];
    if (!booksDcHost) {
      throw new BadRequestException(`Zoho Books ConnectorInstance ${connectorInstanceId}: unknown dataCenter "${dataCenter}"`);
    }
    const baseUrl = `https://www.zohoapis.${dataCenter}/books/v3`;
    return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}), organizationId, baseUrl };
  }

  if (vendor === 'zoho-desk') {
    const orgId = readMetadataString(instance.metadata, 'orgId');
    if (!orgId) {
      throw new BadRequestException(`Zoho Desk ConnectorInstance ${connectorInstanceId} is missing orgId on metadata`);
    }
    // Derive baseUrl from the closed dataCenter enum — NOT from user-supplied text.
    const deskDcHost = DC_HOSTS[dataCenter];
    if (!deskDcHost) {
      throw new BadRequestException(`Zoho Desk ConnectorInstance ${connectorInstanceId}: unknown dataCenter "${dataCenter}"`);
    }
    // accounts.zoho.eu → desk.zoho.eu, accounts.zohocloud.ca → desk.zohocloud.ca
    const baseUrl = `https://${deskDcHost.replace(/^accounts\./, 'desk.')}/api/v1`;
    return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}), orgId, baseUrl };
  }

  // zoho-crm: no additional context fields.
  return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}) };
}

const ZOHO_VENDORS = ['zoho-crm', 'zoho-books', 'zoho-desk'] as const;

export const zohoEntries: MaterialiserEntry[] = ZOHO_VENDORS.map((v) => ({
  authType: ConnectorAuthTypeENUM.API_KEY,
  vendor: v,
  materialise: async (ctx) => ({ vendor: v, authType: ConnectorAuthTypeENUM.API_KEY, creds: await materialiseZoho(v, ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
}));
