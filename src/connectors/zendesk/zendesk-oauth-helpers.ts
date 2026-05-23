// MIRROR of runner/src/connectors/zendesk/oauth.ts — keep in sync.
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface StateClaims {
  organizationId: string;
  subdomain: string;
  returnTo: string;
  nonce: string;
  iat: number;
}

export interface ZendeskTokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  scope: string;
  expires_in?: number;
}

function base64urlEncode(input: string): string {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function base64urlDecode(input: string): string {
  // Restore padding
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function hmacSha256(body: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(body)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

export function signState(claims: StateClaims, secret: string): string {
  const body = base64urlEncode(JSON.stringify(claims));
  const sig = hmacSha256(body, secret);
  return `${body}.${sig}`;
}

export function verifyState(
  token: string,
  secret: string,
  opts: { maxAgeSec: number; now: number },
): StateClaims {
  const dotIndex = token.indexOf('.');
  if (dotIndex === -1) {
    throw new Error('malformed state');
  }

  const body = token.slice(0, dotIndex);
  const providedSig = token.slice(dotIndex + 1);

  const expectedSig = hmacSha256(body, secret);

  // Length-check before timingSafeEqual (which throws if buffer lengths differ)
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');

  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new Error('signature mismatch');
  }

  let claims: StateClaims;
  try {
    claims = JSON.parse(base64urlDecode(body)) as StateClaims;
  } catch {
    throw new Error('malformed state');
  }

  if (opts.now - claims.iat > opts.maxAgeSec) {
    throw new Error('state expired');
  }

  return claims;
}

export function buildAuthorizeUrl(args: {
  subdomain: string;
  clientId: string;
  redirectUri: string;
  scopes: string;
  state: string;
}): string {
  const url = new URL(`https://${args.subdomain}.zendesk.com/oauth/authorizations/new`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', args.clientId);
  url.searchParams.set('redirect_uri', args.redirectUri);
  url.searchParams.set('scope', args.scopes);
  url.searchParams.set('state', args.state);
  return url.toString();
}

type FetchImpl = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

export async function exchangeCodeForToken(args: {
  subdomain: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  fetchImpl?: FetchImpl;
}): Promise<ZendeskTokenResponse> {
  const fetch = args.fetchImpl ?? (globalThis.fetch as unknown as FetchImpl);
  const url = `https://${args.subdomain}.zendesk.com/oauth/tokens`;
  const body = JSON.stringify({
    grant_type: 'authorization_code',
    code: args.code,
    client_id: args.clientId,
    client_secret: args.clientSecret,
    redirect_uri: args.redirectUri,
    scope: 'read write',
  });

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });

  if (!res.ok) {
    throw new Error(`Zendesk token exchange failed with status ${res.status}`);
  }

  return res.json() as Promise<ZendeskTokenResponse>;
}
