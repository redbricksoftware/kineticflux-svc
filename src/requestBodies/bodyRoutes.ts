import { normalizeOauthPath } from '../oauth/express/normalizeOauthPath.js';

const KB = 1024;
const MB = 1024 * KB;

/** From somebody who has not shown who they are: enough to sign in, to register a client or an agent. */
export const OUTSIDER_BODY_LIMIT = 16 * KB;
/** From a user, an MCP client, an agent or a runner. A flow has at most FLOW_MAX_DATA_BYTES. */
export const KNOWN_CALLER_BODY_LIMIT = MB;
/** The documented hard ceiling for webhooks of vendors; each trigger has a limit of its own below it. */
export const WEBHOOK_BODY_LIMIT = 2 * MB;
/** Alerts and bills of token-svc, which are parsed before their signature is checked. A bill has some 200 bytes per model and month. */
export const TOKEN_SVC_BODY_LIMIT = 256 * KB;

/**
 * Routes whose auth IS the HMAC signature over the raw request body, or a secret beside it.
 *
 * IMPORTANT (svc-auth-rbac-15): a NEW webhook route whose path is not below one of these gets
 * {@link OUTSIDER_BODY_LIMIT} and no `rawBody`. Add its prefix here.
 */
export const WEBHOOK_INGRESS_PREFIXES = ['/webhooks', '/triggers/github/events', '/triggers/zendesk/events', '/triggers/slack/events'] as const;

/** The OAuth 2.1 endpoints that take forms, see mountOauth. `/authorize` takes one as well as a query (RFC 6749, 3.1). */
const OAUTH_FORM_PATHS = ['/token', '/register', '/revoke', '/authorize'];

export interface BodyRoute {
  /** For somebody without a valid token. */
  limit: number;
  /** With one. Unset: this route does not look at tokens. */
  limitForKnown?: number;
  /** 'bytes': JSON is not parsed, the handler does it when it has checked the signature. */
  json: 'bytes' | 'parsed';
  form?: 'bytes' | 'parsed';
  /** Keeps the bytes on `req.rawBody`, for a signature over them. */
  keepsBytes?: boolean;
  /** Counted by address with the webhooks (WEBHOOK_IP_RATE_LIMIT_PER_MIN). */
  countsAsWebhook?: boolean;
}

const WEBHOOK: BodyRoute = { limit: WEBHOOK_BODY_LIMIT, json: 'bytes', keepsBytes: true, countsAsWebhook: true };
const GITHUB_WEBHOOK: BodyRoute = { ...WEBHOOK, form: 'bytes' };
const STRIPE: BodyRoute = { ...WEBHOOK, countsAsWebhook: false };
const TOKEN_SVC: BodyRoute = { limit: TOKEN_SVC_BODY_LIMIT, json: 'parsed', keepsBytes: true };
const INTERNAL: BodyRoute = { limit: OUTSIDER_BODY_LIMIT, limitForKnown: KNOWN_CALLER_BODY_LIMIT, json: 'parsed', keepsBytes: true };
const OAUTH: BodyRoute = { limit: OUTSIDER_BODY_LIMIT, json: 'parsed', form: 'parsed' };
const OTHER: BodyRoute = { limit: OUTSIDER_BODY_LIMIT, limitForKnown: KNOWN_CALLER_BODY_LIMIT, json: 'parsed' };

/** The most specific first. */
const BY_PREFIX: ReadonlyArray<readonly [string, BodyRoute]> = [
  ['/webhooks/stripe', STRIPE],
  ['/webhooks/token-svc', TOKEN_SVC],
  ['/triggers/github/events', GITHUB_WEBHOOK],
  ...WEBHOOK_INGRESS_PREFIXES.map((prefix) => [prefix, WEBHOOK] as const),
  ['/internal', INTERNAL],
  ...OAUTH_FORM_PATHS.map((path) => [path, OAUTH] as const),
];

export const isBelow = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/** Express takes a path in any case and with a slash at its end. */
export const normalizePath = normalizeOauthPath;

export function bodyRouteOf(normalizedPath: string): BodyRoute {
  return BY_PREFIX.find(([prefix]) => isBelow(normalizedPath, prefix))?.[1] ?? OTHER;
}
