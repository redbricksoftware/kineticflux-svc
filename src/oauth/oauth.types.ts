// svc/src/oauth/oauth.types.ts

/**
 * The OAuth 2.1 access-token claim set (spec C §6). Access tokens are
 * stateless HS256 JWTs signed with the DEDICATED `MCP_OAUTH_SIGNING_SECRET`
 * (never the platform `JWT_ACCESS_SECRET`). `aud` is exactly one virtual MCP
 * server's canonical URL (RFC 8707), so a token minted for server A can never
 * be replayed against server B. `tokenVersion` is present ONLY on
 * user-subject tokens — the resource-side guard (Task 11) re-checks it so a
 * password change (which bumps the user's tokenVersion) kills outstanding
 * user tokens; client-subject tokens have no version (they die when the
 * client row is disabled).
 */
export interface McpOAuthClaims {
  iss: string;
  aud: string;
  sub: `user:${string}` | `client:${string}`;
  client_id: string;
  organizationId: string;
  mcpServerId: string;
  scope: string;
  tokenVersion?: number;
  /**
   * `user:` subjects only: the consent this token was issued under. A revoked
   * consent keeps its id, and connecting again creates a new one, so a token
   * from before a revocation can never come back to life.
   */
  consentGrantId?: string;
  jti: string;
  iat: number;
  exp: number;
}

/**
 * The authenticated principal the Task 11 resource guard attaches to a
 * request (`req.mcpActor`) after a successful access-token verification.
 */
export interface McpActor {
  kind: 'user' | 'client';
  userId?: string;
  clientId: string;
  organizationId: string;
  mcpServerId: string;
  scopes: string[];
}

/**
 * Thrown by `OAuthTokenService.verifyAccessToken` on any signature / expiry /
 * issuer failure. `reason` is a short machine tag (`invalid_signature`,
 * `expired`, `issuer_mismatch`) that NEVER contains token material, so the
 * Task 11 guard can decide the RFC 6750 response without leaking why the
 * token was rejected.
 */
export class OAuthTokenInvalidError extends Error {
  constructor(public readonly reason: string) {
    super(`oauth access token invalid: ${reason}`);
    this.name = 'OAuthTokenInvalidError';
  }
}
