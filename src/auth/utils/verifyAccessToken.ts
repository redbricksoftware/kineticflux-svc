import jwt from 'jsonwebtoken';
import type { JwtPayload } from 'jsonwebtoken';

/**
 * The single algorithm we sign access tokens with. Pinned everywhere a raw
 * `jwt.verify` runs so verification can never be tricked into accepting a token
 * with a different `alg` header (algorithm-confusion). The passport-jwt
 * strategies pin the same value via `buildAccessTokenStrategyOptions`; this
 * constant is the shared source of truth for non-passport call sites (the
 * impersonation middleware) so the pin cannot drift between them.
 */
export const ACCESS_TOKEN_ALGORITHM = 'HS256' as const;

/**
 * Verify an access token with the HMAC secret, pinned to HS256.
 *
 * Throws (same as `jwt.verify`) on an invalid signature, wrong algorithm,
 * expiry, or malformed token — callers decide how to handle the rejection.
 */
export function verifyAccessToken(token: string, secret: string): JwtPayload | string {
  return jwt.verify(token, secret, { algorithms: [ACCESS_TOKEN_ALGORITHM] });
}
