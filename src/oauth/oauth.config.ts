import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { assertSecret } from '../auth/services/authStartupAssertions.js';

const DEV_PUBLIC_BASE_URL = 'http://localhost:3000';
const DEV_WEB_BASE_URL = 'http://localhost:5173';
const DEV_MCP_OAUTH_SIGNING_SECRET = 'dev-mcp-oauth-secret';

/**
 * Reads `name` from process.env, falling back to `devDefault` outside
 * production-like environments. In production/staging an unset value throws
 * instead of silently falling back — mirrors assertAuthProductionConfig /
 * assertDbProductionConfig (svc/src/auth/services/authStartupAssertions.ts,
 * svc/src/db/dbStartupAssertions.ts).
 */
function requiredInProd(name: string, devDefault: string): string {
  const value = process.env[name];
  if (value) return value;
  if (isProductionLike()) {
    throw new Error(`FATAL: ${name} must be set in production/staging (no dev default). Refusing to boot.`);
  }
  return devDefault;
}

/**
 * The publicly-reachable base URL of THIS svc instance — the audience/issuer
 * root for the OAuth 2.1 authorization server and the prefix of every
 * canonical MCP server resource URL (`canonicalServerUrl` below).
 */
export function getPublicBaseUrl(): string {
  return requiredInProd('PUBLIC_BASE_URL', DEV_PUBLIC_BASE_URL);
}

/** The base URL of the web app — used to build the OAuth consent-page link. */
export function getWebBaseUrl(): string {
  return requiredInProd('WEB_BASE_URL', DEV_WEB_BASE_URL);
}

/** HMAC signing secret for MCP OAuth 2.1 access/refresh tokens. */
export function getMcpOauthSigningSecret(): string {
  return requiredInProd('MCP_OAUTH_SIGNING_SECRET', DEV_MCP_OAUTH_SIGNING_SECRET);
}

/**
 * Validate the STRENGTH of MCP_OAUTH_SIGNING_SECRET in production-like envs
 * (SVC-SEC-124). The MCP OAuth 2.1 access/refresh tokens are HS256-signed with
 * this secret (`oauthToken.service.ts`), so a weak, known-literal, or
 * JWT-shared value lets an attacker forge MCP tokens offline. `getMcpOauth...`
 * above only checks PRESENCE; this adds the assertJwtSecret-grade checks:
 *  - min length + known-bad-literal rejection (incl. this module's dev default,
 *    registered in `authStartupAssertions.KNOWN_BAD_LITERALS`) via `assertSecret`;
 *  - a distinctness check against `JWT_ACCESS_SECRET` so the two independent
 *    HMAC domains (platform JWT vs MCP OAuth) can never share a key — sharing
 *    would couple their rotation and let one key's compromise forge both.
 * No-op outside production/staging so local dev keeps the dev default.
 */
export function assertMcpOauthSigningSecret(value: string | undefined = process.env.MCP_OAUTH_SIGNING_SECRET, jwtAccessSecret: string | undefined = process.env.JWT_ACCESS_SECRET): void {
  if (!isProductionLike()) return;
  assertSecret('MCP_OAUTH_SIGNING_SECRET', value);
  if (jwtAccessSecret !== undefined && value === jwtAccessSecret) {
    throw new Error('FATAL: MCP_OAUTH_SIGNING_SECRET must not equal JWT_ACCESS_SECRET — the MCP OAuth and platform-JWT HMAC domains must use distinct signing keys.');
  }
}

/**
 * Refuse to boot in production-like environments (production OR staging) if
 * any OAuth 2.1 config value is unset. Called from main.ts beside the other
 * boot assertions (assertVaultProductionConfig, assertAuthProductionConfig,
 * assertMailProductionConfig, assertDbProductionConfig).
 */
export function assertOauthProductionConfig(): void {
  getPublicBaseUrl();
  getWebBaseUrl();
  getMcpOauthSigningSecret();
  assertMcpOauthSigningSecret();
}

/**
 * The canonical resource URL of a virtual MCP server — the audience value
 * bound into OAuth 2.1 access tokens issued for it (spec D §4). Must stay in
 * lockstep with `parseCanonicalServerUrl` below.
 */
export function canonicalServerUrl(organizationId: string, slug: string): string {
  return `${getPublicBaseUrl()}/organizations/${organizationId}/mcp/${slug}`;
}

/**
 * Strictly parses a canonical MCP server resource URL back into its
 * `{ organizationId, slug }` parts. Rejects (returns null rather than
 * throwing) on anything that doesn't match `canonicalServerUrl`'s shape
 * exactly: wrong scheme/host, extra or missing path segments, a trailing
 * slash, or any query string/fragment. Callers (e.g. McpServerLookupService)
 * rely on this strictness to avoid resolving a lookalike URL to the wrong
 * server.
 */
export function parseCanonicalServerUrl(url: string): { organizationId: string; slug: string } | null {
  let parsed: URL;
  let base: URL;
  try {
    parsed = new URL(url);
    base = new URL(getPublicBaseUrl());
  } catch {
    return null;
  }
  if (parsed.search || parsed.hash) return null;
  if (parsed.origin !== base.origin) return null;

  const basePath = base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname;
  const prefix = `${basePath}/organizations/`;
  if (!parsed.pathname.startsWith(prefix)) return null;

  const segments = parsed.pathname.slice(prefix.length).split('/');
  if (segments.length !== 3) return null;
  const [organizationId, mcpLiteral, slug] = segments;
  if (mcpLiteral !== 'mcp' || !organizationId || !slug) return null;

  return { organizationId, slug };
}

/** The one scope there is: it opens the MCP server that the token names. */
export const MCP_SCOPE = 'mcp';
