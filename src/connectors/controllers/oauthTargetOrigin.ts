import { HttpException } from '@nestjs/common';
import type { SignInAgainOf } from '../services/signInAgainRefused.exception.js';

/**
 * Resolves the `targetOrigin` used by OAuth callback HTML pages when they
 * `window.opener.postMessage(...)` the result back to the web app.
 *
 * Production boot asserts `WEB_ORIGIN` is set + well-formed (see
 * `assertAuthProductionConfig`), so this helper will return that value in
 * prod. In dev/test, default to the local Vite origin — never to `'*'`,
 * which would broadcast the OAuth payload to any window in the browser.
 *
 * If anyone calls this with `WEB_ORIGIN` unset in production, they have
 * bypassed the boot assertion — surface that loudly rather than silently
 * falling back to a wildcard.
 */
export function resolveOauthTargetOrigin(): string {
  const value = process.env.WEB_ORIGIN;
  if (value && value !== '*') return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('WEB_ORIGIN must be set in production. Boot assertion should have caught this.');
  }
  return 'http://localhost:5173';
}

/**
 * The shape of an OAuth-callback close-page result.
 *  - success: `{ ok: true }` plus the new instance id and any vendor-specific
 *    extras (e.g. Slack `workspaceName`, Shopify `shop`).
 *  - failure: `{ ok: false }` plus a sanitized human-readable message. A sign-in that was to renew
 *    one connection says with a `code` and names why it could not (svc-1037-01).
 *
 * Extra fields are merged verbatim into the postMessage payload — see
 * {@link buildOauthCloseHtml} for the escaping guarantees that make
 * untrusted/derived string values safe to embed.
 */
export type OauthCloseResult = { ok: true; instanceId: string } | ({ ok: false; message: string; code?: string } & SignInAgainOf);

/**
 * Escape a JSON string so it is safe to embed inside an inline HTML `<script>`
 * element. JSON.stringify already escapes quotes and backslashes, but it does
 * NOT escape:
 *   - `<` / `>` — a literal `</script>` inside a string value breaks the
 *     containing script element and opens an XSS / postMessage-injection hole.
 *   - `&` — defensive; avoids any HTML-entity surprises.
 *   - U+2028 / U+2029 — valid in JSON strings but ILLEGAL line terminators in
 *     a JS string literal; left raw they produce a SyntaxError (a parse-level
 *     break that can be leveraged for injection in some contexts).
 *
 * Each is rewritten to its `\uXXXX` JS escape, which is byte-for-byte
 * equivalent when the script runs but cannot terminate the element or the
 * string literal. This is the canonical "safe JSON in HTML" technique.
 */
function escapeJsonForScript(json: string): string {
  return json
    .replace(/</g, '\\u003C')
    .replace(/>/g, '\\u003E')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Renders the shared "the popup is closing itself" page returned by every
 * connector OAuth `/callback`. The page `window.opener.postMessage(...)`s the
 * result back to the web app, then closes itself.
 *
 * SECURITY — this collapses the ~18 hand-rolled `buildCloseHtml` copies into
 * one audited implementation. Two invariants every copy must uphold:
 *
 *  1. XSS / postMessage-injection safe. The entire postMessage payload
 *     (`{ type, ...result, ...extraFields }`) is `JSON.stringify`d and then
 *     run through {@link escapeJsonForScript}, so ANY interpolated value —
 *     `vendor`/`type`, a vendor extra like `workspaceName`/`shop`, the `ok`
 *     flag, or the failure `message` — cannot break out of the `<script>`
 *     element (`</script>`), inject markup (`<img onerror=…>`), or terminate
 *     the JS string literal (U+2028/U+2029). The `targetOrigin` is likewise
 *     stringified+escaped. There is no string-concatenation path that places
 *     an un-escaped value into HTML or JS.
 *
 *  2. The `postMessage` target origin is ALWAYS the validated allowlisted
 *     origin from {@link resolveOauthTargetOrigin} (WEB_ORIGIN in prod, the
 *     dev Vite origin otherwise) — NEVER `'*'`. `resolveOauthTargetOrigin`
 *     throws rather than returning a wildcard, so the payload can never be
 *     broadcast to an arbitrary window.
 *
 * @param messageType  The `type` discriminator on the postMessage payload —
 *                     e.g. `'slack-oauth'`, `'ringcentral-oauth'`. Embedded
 *                     through the same escaping as every other field.
 * @param result       Success (with `instanceId`) or failure (with a
 *                     pre-sanitized `message` — see {@link sanitizeOauthError}).
 * @param extraFields  Vendor-specific extras merged into the payload on
 *                     success (e.g. `{ workspaceName }`, `{ shop }`,
 *                     `{ accountEmail }`). Ignored callers may omit it.
 * @param title        Human label for the page `<title>` and body copy.
 *                     Cosmetic only — callers pass a trusted literal; it is
 *                     HTML-escaped regardless so an untrusted value would
 *                     still be safe.
 * @param nonce        The per-request CSP nonce minted by
 *                     `oauthCallbackCspMiddleware` (httpHardening.ts) for
 *                     THIS response — obtain it via `getCspNonce(res)`.
 *                     Required (SVC-XUX-001): the global CSP's strict
 *                     `script-src 'self'` (no `unsafe-inline`) blocks this
 *                     page's inline `<script>` unless it carries the nonce
 *                     the response header was relaxed with, so there is no
 *                     safe default to fall back to — a caller that forgets
 *                     it fails at compile time instead of silently shipping
 *                     a close page whose script can't run.
 */
export function buildOauthCloseHtml(messageType: string, result: OauthCloseResult, extraFields: Record<string, unknown> | undefined, title: string, nonce: string): string {
  const targetOrigin = resolveOauthTargetOrigin();
  const payloadObject = result.ok ? { type: messageType, ...result, ...extraFields } : { type: messageType, ...result };
  const payload = escapeJsonForScript(JSON.stringify(payloadObject));
  const originLiteral = escapeJsonForScript(JSON.stringify(targetOrigin));
  const safeTitle = escapeHtmlText(title);
  // The window closes at once, unless its opener is gone: then this is all the user sees.
  const outcome = result.ok ? `${safeTitle} connected.` : `${safeTitle} was not connected. ${escapeHtmlText(result.message)}`;
  const safeNonce = escapeHtmlText(nonce);
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${safeTitle}${result.ok ? ' connected' : ''}</title></head>
<body>
  <p>${outcome} This window should close automatically. <a href="javascript:window.close()">Close manually</a> if it doesn't.</p>
  <script nonce="${safeNonce}">
    (function () {
      try {
        if (window.opener) {
          window.opener.postMessage(${payload}, ${originLiteral});
        }
      } catch (e) {
        // postMessage can throw if the opener has navigated away. Swallow —
        // the manual-close link is the fallback.
      }
      setTimeout(function () { window.close(); }, 100);
    })();
  </script>
</body>
</html>`;
}

/** HTML-escape a plain-text value for safe interpolation into element content. */
function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\u2028/g, '&#8232;')
    .replace(/\u2029/g, '&#8233;');
}

/**
 * Sanitize an error caught in an OAuth `/callback` handler into a message that
 * is safe to render on the close page and postMessage back to the web app.
 *
 * Policy: surface the message ONLY when the error is one of OUR own controlled
 * `HttpException`s (every OAuth service throws `BadRequestException` /
 * `ServiceUnavailableException` with a curated, user-facing message). For ANY
 * other error — a raw `fetch` `TypeError`, a `RangeError`, a driver/Redis
 * error, an unexpected upstream `Error` — return a FIXED generic string so we
 * never leak an internal/upstream/stack message to the browser.
 *
 * This is a deliberate tightening over the prior
 * `err instanceof Error ? err.message : 'OAuth failed.'`, which leaked the
 * message of EVERY `Error`.
 */
export function sanitizeOauthError(err: unknown): string {
  if (err instanceof HttpException) {
    const message = err.message;
    return typeof message === 'string' && message.length > 0 ? message : 'OAuth failed.';
  }
  return 'OAuth failed.';
}
