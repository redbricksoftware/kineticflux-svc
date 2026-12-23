/**
 * For a request that carries a credential to a vendor. `fetch` follows a redirect by itself, with the body of a 307 or
 * 308 and so with the secret in it, to an address that nobody checked. A token endpoint has no reason to send one, so
 * it is an error like an endpoint that cannot be reached (svc-032-09).
 */
export const fetchNoRedirect = (url: string | URL, init: Omit<RequestInit, 'redirect'>): Promise<Response> => fetch(url, { ...init, redirect: 'error' });
