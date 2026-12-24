import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { OAuthAuthorizationService } from '../services/oauthAuthorization.service.js';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { UserService } from '../../auth/services/user.service.js';
import { MCP_SCOPE, canonicalServerUrl, getPublicBaseUrl } from '../oauth.config.js';
import { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import { OAuthClientService } from '../services/oauthClient.service.js';
import { OAuthTokenService } from '../services/oauthToken.service.js';
import { McpActor, McpOAuthClaims, OAuthTokenInvalidError } from '../oauth.types.js';

type BearerError = 'invalid_token' | 'insufficient_scope';

/**
 * Builds an RFC 6750 / RFC 9728 `WWW-Authenticate: Bearer …` challenge.
 *
 * `resource_metadata` is ALWAYS advertised (RFC 9728 §5.1) so a client that
 * gets a 401/403 can bootstrap discovery of the authorization server from the
 * PRM document. The `error` attribute (RFC 6750 §3.1) is included only when we
 * actually saw a token: `invalid_token` for a token that failed verification,
 * `insufficient_scope` for a valid token aimed at the wrong / disabled / revoked
 * target. On the initial bearer-missing challenge there is no token yet, so no
 * `error` attribute is emitted — just the PRM pointer.
 */
function bearerChallenge(prmUrl: string, error?: BearerError): string {
  const params = [`resource_metadata="${prmUrl}"`];
  if (error) params.unshift(`error="${error}"`);
  if (error === 'insufficient_scope') params.push(`scope="${MCP_SCOPE}"`);
  return `Bearer ${params.join(', ')}`;
}

/**
 * Resource-side OAuth 2.1 access-token verification guard (spec C §8) — the
 * enforcement keystone that sub-project D mounts in front of every virtual MCP
 * server endpoint (`/organizations/:orgId/mcp/:slug`).
 *
 * Runs the §8 check chain IN ORDER, short-circuiting at the first failure:
 *
 *  1. Bearer present            → else 401 + PRM `WWW-Authenticate` (bootstrap)
 *  2. JWT signature/exp/iss     → else 401 (`error="invalid_token"`)
 *  3. `aud` EXACTLY equals the canonical URL of the path's org+slug → else 403
 *  4. path `orgId` === claim `organizationId`                       → else 403
 *  5. enabled server row exists AND its `mcpServerId` === claim     → else 403
 *  6. client row exists AND is not disabled (`disabledAt` null)     → else 403
 *  7. `sub` scheme is `user:` or `client:` (else 403, fail-closed); for
 *     `user:` subjects, user exists AND `tokenVersion` matches      → else 403
 *  8. for `user:` subjects, the consent the token was issued under
 *     still stands (svc-071-01)                                     → else 401
 *
 * Status split (RFC 6750): 401 for an unusable/invalid token (steps 1-2);
 * 403 (`insufficient_scope`) for a cryptographically-valid token pointed at the
 * wrong resource, or belonging to a disabled client / revoked user (steps 3-7).
 *
 * On success it attaches the authenticated principal at `req.mcpActor` and
 * returns true. It NEVER logs or echoes token material.
 *
 * SECURITY-CRITICAL — step 7 is the enforcement side of password-change
 * revocation, AND the fail-closed subject-scheme check. A `sub` that starts
 * with neither `user:` nor `client:` is denied outright rather than falling
 * into the client bucket by default — a future/unexpected scheme must never
 * silently gain client-level trust. A `user:` token whose `tokenVersion`
 * claim is ABSENT or STALE is rejected: `mintAccessToken` embeds
 * `tokenVersion` on every user token, so a user token without one is
 * malformed/forged, and a stale one predates a password change (which bumps
 * `users.tokenVersion`). Treating undefined as a pass would make revocation
 * bypassable, so undefined-on-a-user-token is a mismatch. Client-subject
 * tokens carry no version and skip this check (they die at step 6 when the
 * client row is disabled).
 */
@Injectable()
export class McpOAuthGuard implements CanActivate {
  constructor(
    private readonly tokenService: OAuthTokenService,
    private readonly serverLookup: McpServerLookupService,
    private readonly clientService: OAuthClientService,
    private readonly userService: UserService,
    private readonly authorization: OAuthAuthorizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request & { mcpActor?: McpActor }>();
    const res = http.getResponse<Response>();

    // The route is `/organizations/:orgId/mcp/:slug`; both params are always
    // present when this guard is mounted. Coerce to string for the PRM/canonical
    // builders (Express types params as string).
    const orgId = String(req.params.orgId ?? '');
    const slug = String(req.params.slug ?? '');
    // Encoded as in the path: a decoded control character is not allowed in a header (svc-914-06).
    const prmUrl = `${getPublicBaseUrl()}/.well-known/oauth-protected-resource/organizations/${encodeURIComponent(orgId)}/mcp/${encodeURIComponent(slug)}`;

    // ── Step 1: bearer present ──────────────────────────────────────────────
    const token = extractBearer(req.headers.authorization);
    if (!token) {
      res.setHeader('WWW-Authenticate', bearerChallenge(prmUrl));
      throw new UnauthorizedException('missing bearer token');
    }

    // ── Step 2: JWT signature / exp / iss ───────────────────────────────────
    let claims: McpOAuthClaims;
    try {
      claims = await this.tokenService.verifyAccessToken(token);
    } catch (err) {
      if (err instanceof OAuthTokenInvalidError) {
        res.setHeader('WWW-Authenticate', bearerChallenge(prmUrl, 'invalid_token'));
        throw new UnauthorizedException('invalid access token');
      }
      throw err;
    }

    // Everything past here is a VALID token aimed at the wrong / disabled /
    // revoked target ⇒ 403 insufficient_scope (RFC 6750).
    const deny = (): never => {
      res.setHeader('WWW-Authenticate', bearerChallenge(prmUrl, 'insufficient_scope'));
      throw new ForbiddenException('token not valid for this MCP server');
    };

    // The user approved what the scope says, so a token without it opens nothing. (svc-070-01)
    const scopes = claims.scope.split(' ');
    if (!scopes.includes(MCP_SCOPE)) deny();

    // ── Step 3: audience is an EXACT string compare ─────────────────────────
    if (claims.aud !== canonicalServerUrl(orgId, slug)) deny();

    // ── Step 4: path org matches the claim org ──────────────────────────────
    if (orgId !== claims.organizationId) deny();

    // ── Step 5: enabled server row whose mcpServerId matches the claim ──────
    const server = await this.serverLookup.findEnabled(orgId, slug);
    if (!server || server.mcpServerId !== claims.mcpServerId) deny();

    // ── Step 6: client row exists and is not disabled ───────────────────────
    const client = await this.clientService.getClientRow(claims.client_id);
    if (!client || client.disabledAt !== null) deny();

    // ── Step 7: subject-scheme discrimination + tokenVersion re-check ───────
    // Fail-closed: a `sub` must match a KNOWN scheme. Anything else (a future
    // scheme, a malformed/forged claim) is rejected rather than silently
    // falling into the client bucket.
    const isUser = claims.sub.startsWith('user:');
    const isClient = claims.sub.startsWith('client:');
    if (!isUser && !isClient) deny();
    let userId: string | undefined;
    if (isUser) {
      userId = claims.sub.slice('user:'.length);
      const user = await this.userService.findActiveById(userId);
      // Missing/inactive user, OR a missing/mismatched tokenVersion, is a reject.
      // `undefined` claim tokenVersion is treated as a mismatch, NOT a skip.
      if (!user || claims.tokenVersion === undefined || user.tokenVersion !== claims.tokenVersion) deny();

      // ── Step 8: the user's consent still stands ───────────────────────────
      // Read on every request, from the primary, so that revoking a connected
      // app takes effect on every server at once. 401 invalid_token is the
      // RFC 6750 answer for a revoked token: the client starts a new
      // authorization, and the user is asked again.
      const consentGrantId = claims.consentGrantId;
      const stands = consentGrantId !== undefined && (await this.authorization.isConsentStanding({ consentGrantId, userId, clientId: claims.client_id, mcpServerId: claims.mcpServerId, organizationId: claims.organizationId }));
      if (!stands) {
        res.setHeader('WWW-Authenticate', bearerChallenge(prmUrl, 'invalid_token'));
        throw new UnauthorizedException('access to this app was revoked');
      }

      // ── Step 9: live RBAC check (C-7) ─────────────────────────────────────
      // Ensure the user still holds FLOW_EXECUTE in the target organization
      // at the guard boundary as well as at tool dispatch time.
      const userPermissions = await this.userService.computeUserPermissions(userId);
      if (!evaluateUserPermissions({ sub: userId, userPermissions }, claims.organizationId, { requireAll: [PermissionENUM.FLOW_EXECUTE] })) {
        deny();
      }
    }

    req.mcpActor = {
      kind: isUser ? 'user' : 'client',
      userId,
      clientId: claims.client_id,
      organizationId: claims.organizationId,
      mcpServerId: claims.mcpServerId,
      scopes,
    };
    return true;
  }
}

/**
 * Extracts the token from an `Authorization: Bearer <token>` header (header
 * transport only — the PRM advertises `bearer_methods_supported: ['header']`).
 * Returns null for a missing, array-valued, or non-Bearer header, or an empty
 * token.
 */
function extractBearer(authorization: string | string[] | undefined): string | null {
  const raw = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!raw || !raw.startsWith('Bearer ')) return null;
  const token = raw.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}
