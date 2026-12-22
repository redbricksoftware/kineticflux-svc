// Per-module OAuth 2.1 audit event-name constants (program C task 12). Mirrors
// src/mcp/events/mcp.events.ts + src/assist/events/assist.events.ts — there is no
// central events enum in shared-dto. Every name is dispatched through
// OauthAuditService.record, whose payload-hygiene guard keeps raw
// token/secret/code/ticket material out of every payload (ids/kinds/grantType/
// reason/counts only).
export const OAUTH_EVENTS = {
  CLIENT_REGISTERED: 'oauth.client.registered', // RFC 7591 dynamic (public) client registration
  CLIENT_MINTED: 'oauth.client.minted', // admin-provisioned confidential client (client_credentials)
  CLIENT_DISABLED: 'oauth.client.disabled', // admin disable of a client
  CONSENT_GRANTED: 'oauth.consent.granted',
  CONSENT_DENIED: 'oauth.consent.denied',
  CONSENT_REVOKED: 'oauth.consent.revoked', // the user, or an admin of the organization, cut off a connected app
  TOKEN_ISSUED: 'oauth.token.issued',
  TOKEN_REFUSED: 'oauth.token.refused',
  REFRESH_REUSE_DETECTED: 'oauth.refresh.reuse_detected', // genuine replay of a spent token — family revoked
  REFRESH_REPLAY_GRACE: 'oauth.refresh.replay_grace', // benign concurrent double-submit inside the grace window — NOT an alarm (SVC-SEC-135)
  GC_SWEPT: 'oauth.gc.swept', // daily garbage-collector summary (row counts only)
} as const;

export type OauthEventName = (typeof OAUTH_EVENTS)[keyof typeof OAUTH_EVENTS];

/** OAuth grant type recorded on TOKEN_ISSUED / TOKEN_REFUSED audit events. */
export type OauthGrantType = 'authorization_code' | 'refresh_token' | 'client_credentials';

/** Token subject kind — a user-delegated token vs. a machine (client_credentials) token. */
export type OauthTokenSubKind = 'user' | 'client';
