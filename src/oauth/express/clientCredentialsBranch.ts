import { UnauthorizedException } from '@nestjs/common';
import type { Request, RequestHandler, Response } from 'express';
import { canonicalServerUrl } from '../oauth.config.js';
import type { OAuthClientService } from '../services/oauthClient.service.js';
import type { OAuthTokenService } from '../services/oauthToken.service.js';
import type { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import type { OauthAuditService } from '../services/oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';
import { normalizeOauthPath } from './normalizeOauthPath.js';

/** RFC 6749 §5.2 error response for a failed/absent client authentication. */
function respondInvalidClient(res: Response, description: string): void {
  // RFC 6749 §5.2: when the client attempted `client_secret_basic`, the AS
  // SHOULD respond with `WWW-Authenticate: Basic`.
  res.setHeader('WWW-Authenticate', 'Basic');
  res.status(401).json({ error: 'invalid_client', error_description: description });
}

/** RFC 8707 error response for a `resource` that doesn't name the client's bound server. */
function respondInvalidTarget(res: Response, description: string): void {
  res.status(400).json({ error: 'invalid_target', error_description: description });
}

/**
 * Extracts client credentials from a `client_secret_basic` (Authorization:
 * Basic) header OR a `client_secret_post` body (`client_id`/`client_secret`),
 * preferring the header. Returns null when neither is present or a Basic header
 * is malformed. Our client ids (`client_<hex>`) and secrets (base64url) contain
 * no reserved characters, so no form-urlencoding round-trip of the decoded
 * userinfo is needed.
 */
function extractClientCredentials(req: Request): { clientId: string; clientSecret: string } | null {
  const authz = req.headers.authorization;
  if (authz && authz.startsWith('Basic ')) {
    const decoded = Buffer.from(authz.slice('Basic '.length).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep === -1) return null;
    const clientId = decoded.slice(0, sep);
    const clientSecret = decoded.slice(sep + 1);
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const clientId = body.client_id;
  const clientSecret = body.client_secret;
  if (typeof clientId === 'string' && clientId.length > 0 && typeof clientSecret === 'string' && clientSecret.length > 0) {
    return { clientId, clientSecret };
  }
  return null;
}

async function handleClientCredentials(req: Request, res: Response, clientService: OAuthClientService, tokenService: OAuthTokenService, serverLookup: McpServerLookupService, auditService: OauthAuditService): Promise<void> {
  const creds = extractClientCredentials(req);
  if (!creds) {
    auditService.record(OAUTH_EVENTS.TOKEN_REFUSED, { grantType: 'client_credentials', reason: 'invalid_client' });
    respondInvalidClient(res, 'client authentication required (client_secret_basic or client_secret_post)');
    return;
  }

  // authenticateConfidential throws UnauthorizedException on any rejection; a
  // raw express middleware is OUTSIDE Nest's exception layer, so we must convert
  // it to the RFC 6749 JSON error ourselves.
  let client: Awaited<ReturnType<OAuthClientService['authenticateConfidential']>>;
  try {
    client = await clientService.authenticateConfidential(creds.clientId, creds.clientSecret);
  } catch (err) {
    if (!(err instanceof UnauthorizedException)) throw err; // answered below as 503
    auditService.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: creds.clientId, grantType: 'client_credentials', reason: 'invalid_client' });
    respondInvalidClient(res, 'client authentication failed');
    return;
  }

  // A CONFIDENTIAL client is always bound to an org + server (mintConfidentialClient
  // sets both from required inputs; the columns are nullable only for DYNAMIC
  // public clients, which authenticateConfidential rejects). A null here is a
  // data-integrity impossibility — narrow to non-null and fail closed if it ever
  // occurs rather than mint an unbound token.
  if (!client.organizationId || !client.mcpServerId) {
    auditService.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: client.clientId, grantType: 'client_credentials', reason: 'invalid_client' });
    respondInvalidClient(res, 'confidential client is not bound to an organization/server');
    return;
  }
  const { organizationId, mcpServerId } = client;

  // The confidential row carries organizationId + mcpServerId but not the slug;
  // resolve it org-scoped to build the token `aud` and validate any `resource`.
  const server = await serverLookup.findByIdInOrg(mcpServerId, organizationId);
  if (!server) {
    // FK-protected in practice; defensive — without the bound server we cannot
    // establish the audience this client is entitled to.
    auditService.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: client.clientId, grantType: 'client_credentials', reason: 'invalid_target' });
    respondInvalidTarget(res, 'the MCP server bound to this client could not be resolved');
    return;
  }

  const expectedResource = canonicalServerUrl(organizationId, server.slug);
  const resource = (req.body as Record<string, unknown> | undefined)?.resource;
  if (typeof resource === 'string' && resource.length > 0 && resource !== expectedResource) {
    auditService.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: client.clientId, grantType: 'client_credentials', reason: 'invalid_target' });
    respondInvalidTarget(res, 'resource does not match the MCP server bound to this client');
    return;
  }

  const { accessToken, expiresIn } = await tokenService.mintAccessToken({
    sub: `client:${client.clientId}`,
    clientId: client.clientId,
    organizationId,
    mcpServerId,
    slug: server.slug,
    scope: client.scope,
    // NO tokenVersion — client-subject tokens never carry one (they die when
    // the client row is disabled, checked at resource time).
  });

  auditService.record(OAUTH_EVENTS.TOKEN_ISSUED, {
    clientId: client.clientId,
    subKind: 'client',
    organizationId,
    mcpServerId,
    grantType: 'client_credentials',
  });

  res.status(200).json({
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: expiresIn,
    scope: client.scope,
    // NO refresh_token — client_credentials is non-interactive; the client
    // re-presents its secret to mint a fresh access token.
  });
}

/**
 * Express middleware implementing the OAuth 2.1 `client_credentials` grant
 * (spec C §7) — the machine-to-machine branch the MCP SDK's `/token` handler
 * explicitly REFUSES, so it must run BEFORE `mcpAuthRouter`.
 *
 * Acts ONLY on `POST /token` whose parsed body `grant_type === 'client_credentials'`;
 * every other method/path/grant falls straight through via `next()` to the SDK
 * router. On success it mints a `sub: client:<id>` access token (no refresh
 * token). Because express sits outside Nest's exception filter, every error
 * path writes its own RFC 6749 JSON response here.
 */
export function clientCredentialsBranch(clientService: OAuthClientService, tokenService: OAuthTokenService, serverLookup: McpServerLookupService, auditService: OauthAuditService): RequestHandler {
  return (req, res, next) => {
    // Compare the NORMALIZED path (SVC-SEC-132's sibling): Express routes
    // `/token/`, `/Token` and `/TOKEN/` to the same handler, so an exact compare
    // would fall through to the SDK router — which explicitly REFUSES
    // client_credentials — and the client would lose a grant it is entitled to
    // with no record of the attempt in this branch's audit trail.
    if (req.method !== 'POST' || normalizeOauthPath(req.path) !== '/token') {
      next();
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.grant_type !== 'client_credentials') {
      next();
      return;
    }

    void handleClientCredentials(req, res, clientService, tokenService, serverLookup, auditService).catch((err: unknown) => {
      // eslint-disable-next-line no-console -- no NestJS logger at express-mount time.
      console.warn('[clientCredentialsBranch] unexpected error:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(503).json({ error: 'server_error', error_description: 'unexpected error issuing client_credentials token' });
      }
    });
  };
}
