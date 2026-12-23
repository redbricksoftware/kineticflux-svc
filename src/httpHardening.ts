/**
 * HTTP-layer hardening helpers used by the composition root (`main.ts`).
 *
 * These live in their own module (rather than inline in `main.ts`) so they can
 * be unit-tested in isolation. Importing `main.ts` directly executes
 * `bootstrap()` at module load, which would attempt to stand up the whole Nest
 * app — so any pure logic worth testing is hoisted here.
 */

import { randomBytes } from 'node:crypto';
import { InternalServerErrorException } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import helmet, { type HelmetOptions } from 'helmet';
import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';

/**
 * The deployment-wide strict CSP mounted first in `main.ts`'s bootstrap(): a
 * JSON API, no inline scripts, no cross-origin framing. Hoisted into a
 * function (rather than left inline in `main.ts`) so
 * `oauthCallbackCspMiddleware`'s unit test below can compose it with the
 * EXACT production directives — proving "the global policy is unchanged
 * elsewhere" against the real config object, not a hand-copied duplicate that
 * could silently drift from `main.ts`.
 */
export function buildGlobalHelmetOptions(): Readonly<HelmetOptions> {
  return {
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  };
}

/**
 * Matches EXACTLY the connector OAuth callback routes — `GET
 * /connectors/<vendor>/oauth/callback` — never a prefix/substring match, so it
 * can't accidentally widen to a sibling route (`/oauth/start`, `/oauth/status`)
 * or a webhook ingress path.
 */
export const OAUTH_CALLBACK_PATH_PATTERN = /^\/connectors\/[^/]+\/oauth\/callback$/;

/**
 * SECURITY/XUX (SVC-XUX-001): every connector OAuth callback
 * (`buildOauthCloseHtml`, `src/connectors/controllers/oauthTargetOrigin.ts`)
 * renders an inline `<script>` that `window.opener.postMessage`s the OAuth
 * result back to the web app and closes the popup. The global CSP above is a
 * strict `script-src 'self'` with NO `'unsafe-inline'` — that silently
 * blocked the close-page script on every one of the ~21 connector OAuth
 * callback routes: the postMessage never fired and the popup never closed.
 *
 * This middleware relaxes `script-src` ONLY for those exact routes, using a
 * fresh per-request nonce rather than `'unsafe-inline'` (which would let ANY
 * inline script execute, not just our own — a materially bigger hole, and
 * these pages interpolate a sanitized-but-still-caller-influenced OAuth error
 * message). Mounted AFTER the global helmet call in `main.ts` — Express runs
 * path-scoped middleware in mount order, so this second CSP header write wins
 * for a matching path and leaves every other route on the strict global
 * policy untouched (same ordering trick `main.ts` already uses for the
 * `/api/docs` Swagger relaxation).
 *
 * It also turns off the opener policy for these routes: the page must reach the
 * window that opened it (svc-026-01).
 *
 * The minted nonce is stashed on `res.locals.cspNonce` for
 * {@link getCspNonce} to read — `buildOauthCloseHtml`'s callers pass it
 * through so the `<script nonce="...">` attribute matches the header.
 */
export function oauthCallbackCspMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!OAUTH_CALLBACK_PATH_PATTERN.test(req.path)) {
      next();
      return;
    }
    const nonce = randomBytes(16).toString('base64');
    res.locals.cspNonce = nonce;
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", `'nonce-${nonce}'`],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
        },
      },
      // svc-026-01: helmet's default `same-origin` puts this page in a browsing context
      // group of its own, where `window.opener` is null and the result cannot be sent.
      crossOriginOpenerPolicy: { policy: 'unsafe-none' },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })(req, res, next);
  };
}

/**
 * Reads the per-request CSP nonce minted by {@link oauthCallbackCspMiddleware}.
 * Throws (rather than silently returning an empty/undefined nonce) if the
 * middleware never ran — e.g. a new OAuth-callback-style route added without
 * routing through `OAUTH_CALLBACK_PATH_PATTERN` — so a wiring mistake fails
 * loudly at request time instead of shipping a close page whose inline script
 * is silently blocked by the (still-strict, un-relaxed) global CSP, exactly
 * reproducing SVC-XUX-001.
 */
export function getCspNonce(res: Response): string {
  const nonce: unknown = res.locals.cspNonce;
  if (typeof nonce !== 'string' || nonce.length === 0) {
    throw new InternalServerErrorException('CSP nonce missing on this response — oauthCallbackCspMiddleware must run before any route that calls buildOauthCloseHtml (see main.ts bootstrap order).');
  }
  return nonce;
}

/**
 * Resolve the Express `trust proxy` setting from TRUST_PROXY (L2 hardening).
 * Express accepts boolean | hop-count | a comma-list of IPs/subnets or the
 * preset names loopback/linklocal/uniquelocal. The previous code passed any
 * non-numeric string straight through, so a typo or hostile value silently
 * became a "trusted subnet" pattern. Validate against the allowlist and throw
 * on anything else so misconfiguration fails fast at boot.
 *
 * A blank value (`TRUST_PROXY=`, the line of .env.example) is not set. `required`: refuse that.
 */
export function resolveTrustProxy(raw: string | undefined, required = false): boolean | number | string {
  if (raw === undefined || raw.trim() === '') {
    if (!required) return 1;
    throw new Error('FATAL: NODE_ENV=production/staging but TRUST_PROXY is unset. Set it explicitly (e.g. 1 for a single LB, 2 for nested LBs, or false to disable). Refusing to boot.');
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;

  const asNum = Number(raw);
  if (!Number.isNaN(asNum)) {
    if (!Number.isInteger(asNum) || asNum < 0) {
      throw new Error(`FATAL: TRUST_PROXY numeric value must be a non-negative integer hop count, got "${raw}".`);
    }
    return asNum;
  }

  // Non-numeric: must be a comma-list of presets / IPv4 / IPv6 / CIDR.
  const PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);
  const ipv4Cidr = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
  const ipv6Cidr = /^[0-9a-fA-F:]+(\/\d{1,3})?$/;
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`FATAL: TRUST_PROXY is set but empty.`);
  }
  for (const p of parts) {
    if (!PRESETS.has(p) && !ipv4Cidr.test(p) && !ipv6Cidr.test(p)) {
      throw new Error(`FATAL: TRUST_PROXY entry "${p}" is not a hop count, boolean, preset (loopback/linklocal/uniquelocal), IP, or CIDR.`);
    }
  }
  return raw;
}

/**
 * Routes whose auth IS the HMAC signature over the raw request body. They need
 * both the original bytes preserved (for signature recomputation) and the
 * wider 2mb body cap; every other route is capped at the documented 1mb
 * per-trigger default. Mounted ahead of the global JSON parser in `main.ts`
 * (Express runs path-scoped middleware first, so the larger limit wins here).
 *
 * IMPORTANT (svc-auth-rbac-15): any NEW HMAC-authenticated webhook route whose
 * path prefix is NOT listed here falls under the global 1mb body-parser cap —
 * rawBody is still captured (the global parser also installs captureRawBody, so
 * HMAC verification keeps working), but valid vendor payloads >1mb are rejected
 * with 413. Add the prefix here when you add a new webhook ingress endpoint.
 * Future: derive this list from the trigger connector registry automatically.
 */
export const WEBHOOK_INGRESS_PREFIXES = ['/webhooks', '/triggers/github/events', '/triggers/zendesk/events', '/triggers/slack/events'] as const;

/** Global (non-webhook) JSON body cap — matches the documented per-trigger default. */
export const GLOBAL_JSON_BODY_LIMIT = '1mb';

/** Webhook-ingress JSON body cap — the documented hard ceiling for vendor payloads. */
export const WEBHOOK_JSON_BODY_LIMIT = '2mb';

/**
 * Mounts the body parsers of svc, which are the only ones (Nest's own is off).
 *
 * SECURITY (audit M1): body-size limits are split by route class.
 *  - The global JSON parser caps at 1mb. This matches the documented per-trigger
 *    default and bounds memory for the bulk of the API (CRUD routes that never need
 *    a megabyte of JSON).
 *  - Webhook/HMAC ingress routes get a wider 2mb parser mounted *before* the global
 *    one (Express runs path-scoped middleware first), so the larger limit wins for
 *    them. These are the only routes that legitimately receive vendor payloads up to
 *    the documented 2mb hard cap; the ingress service re-checks the per-trigger limit
 *    inside the handler.
 *
 * Each one keeps the original bytes on `req.rawBody`, which HMAC signatures are
 * computed over. GitHub also sends forms, and signs them as they were sent; the
 * controller reads the form. (svc-027-03)
 */
export function mountBodyParsers(app: { use(...args: unknown[]): unknown }): void {
  const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
    req.rawBody = Buffer.from(buf);
  };
  for (const prefix of WEBHOOK_INGRESS_PREFIXES) app.use(prefix, express.json({ limit: WEBHOOK_JSON_BODY_LIMIT, verify: captureRawBody }));
  app.use('/triggers/github/events', express.raw({ type: 'application/x-www-form-urlencoded', limit: WEBHOOK_JSON_BODY_LIMIT, verify: captureRawBody }));
  app.use(express.json({ limit: GLOBAL_JSON_BODY_LIMIT, verify: captureRawBody }));
}

/**
 * CORS custom request headers allowed on cross-origin requests.
 *
 * SECURITY (XC-jwt-cors-cookies-F1): on a cross-origin (sibling-subdomain)
 * deployment the browser BLOCKS any preflight whose request headers are not
 * listed here. This breaks authenticated writes silently in cross-origin
 * topologies (unit/e2e tests run same-origin and miss it).
 *
 * Keep this list in sync with every custom header the web client and gateway
 * send to svc:
 *   - X-Impersonation-Elevate / X-Impersonation-Reason — sent by web/src/api/client.ts
 *     on every non-GET mutating request during platform-admin impersonation;
 *     required by PlatformImpersonationReadOnlyGuard. X-Impersonation-Reason's
 *     value is base64 of the reason's UTF-8 bytes (WEB-BUG-002) — decoded by
 *     platform/helpers/impersonationReasonTransport.ts, fail-closed.
 *   - Idempotency-Key — sent by web with a credit top-up (useBilling.ts).
 *   - Last-Event-ID — sent by web when it takes up the events of a run again.
 *   - X-Request-Id — propagated by the web client and sse-gateway for tracing.
 *
 * Standard headers (Authorization, Content-Type) are intentionally listed
 * explicitly rather than via a wildcard to maintain a closed allowlist.
 */
export const CORS_ALLOWED_HEADERS = ['Authorization', 'Content-Type', 'Idempotency-Key', 'Last-Event-ID', 'X-Impersonation-Elevate', 'X-Impersonation-Reason', 'X-Request-Id'] as const;

/** Set on a list that has more rows than were sent. */
export const RESULTS_TRUNCATED_HEADER = 'X-Results-Truncated';

/** The response headers that web may read when it is on another origin than svc. */
export const CORS_EXPOSED_HEADERS = [RESULTS_TRUNCATED_HEADER, 'Retry-After'] as const;

/**
 * Whether to mount Swagger UI / openapi.json at all. Enabled by default outside
 * a production-like env; requires the explicit `ENABLE_SWAGGER=true` opt-in
 * once `isProductionLike()` is true (production or staging).
 *
 * SVC-SEC-228/244: this and `swaggerRequiresAuth` below used to be the LONE
 * gates in `main.ts` still on a raw `NODE_ENV === 'production'` string check —
 * every sibling gate (CORS, TRUST_PROXY, the Redis-not-public assertion) had
 * already migrated to `isProductionLike()` so staging inherits the same
 * production posture. Because `isProductionLike()` treats staging as
 * production-like, this enablement check now defaults OFF in staging too
 * (previously `NODE_ENV !== 'production'` defaulted swagger ON in staging).
 */
export function isSwaggerEnabled(): boolean {
  return !isProductionLike() || process.env.ENABLE_SWAGGER === 'true';
}

/**
 * Whether a mounted Swagger UI must be gated behind Basic-Auth
 * (SWAGGER_USERNAME/SWAGGER_PASSWORD).
 *
 * SVC-SEC-228/244: previously gated on the raw `NODE_ENV === 'production'`, so
 * a staging deploy with `ENABLE_SWAGGER=true` served the full OpenAPI document
 * with NO auth even though `isProductionLike()` — used by every sibling
 * main.ts gate — already treats staging as production-like.
 */
export function swaggerRequiresAuth(): boolean {
  return isProductionLike();
}
