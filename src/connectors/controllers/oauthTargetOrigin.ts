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
