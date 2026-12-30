import { capResponseBody, DEFAULT_MAX_RESPONSE_BYTES } from './fetchPinned.js';

/**
 * For a request that carries a credential to a vendor. `fetch` follows a redirect by itself, with the body of a 307 or
 * 308 and so with the secret in it, to an address that nobody checked. A token endpoint has no reason to send one, so
 * it is an error like an endpoint that cannot be reached (svc-032-09).
 *
 * The answer is read here, up to a limit that no answer about a token comes near: many callers take whatever
 * `resp.json()` throws for an answer without a token, and would tell the user that. (svc-262-20)
 */
export async function fetchNoRedirect(url: string | URL, init: Omit<RequestInit, 'redirect'>): Promise<Response> {
  const resp = await fetch(url, { ...init, redirect: 'error' });
  if (!resp.body) return resp;
  const body = await capResponseBody(resp, DEFAULT_MAX_RESPONSE_BYTES).arrayBuffer();
  return new Response(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
}
