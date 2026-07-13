import { createHash } from 'node:crypto';

/**
 * Hex sha256 — the at-rest form of every opaque OAuth 2.1 handle (refresh
 * token, pending-authorization ticket, authorization code); the raw string
 * handed to the client is never persisted, only this digest. Shared by
 * OAuthTokenService and OAuthAuthorizationService (program C final-gate
 * cleanup, M1) — was previously duplicated verbatim in both.
 */
export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}
