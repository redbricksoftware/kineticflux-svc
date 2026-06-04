import type { Request } from 'express';
import { isHttpsRequest } from './auth.controller.js';

/** Build a minimal Request stand-in for the protocol probe. */
function req(opts: { secure?: boolean; xfp?: string | string[] }): Request {
  return {
    secure: opts.secure ?? false,
    headers: opts.xfp === undefined ? {} : { 'x-forwarded-proto': opts.xfp },
  } as unknown as Request;
}

describe('isHttpsRequest (refresh-cookie Secure gate)', () => {
  it('is true when Express already marked the request secure (trust proxy resolved https)', () => {
    expect(isHttpsRequest(req({ secure: true }))).toBe(true);
  });

  it('is false on a genuine plain-http request (local dev) — no Secure flag', () => {
    expect(isHttpsRequest(req({ secure: false }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'http' }))).toBe(false);
  });

  // svc-auth-rbac-10: the direct X-Forwarded-Proto read was removed. The header
  // is now honored ONLY via Express's `req.secure` (which respects the validated
  // `trust proxy` allowlist). A spoofed header on a plain-http request must NOT
  // flip the Secure flag.
  it('ignores a spoofed X-Forwarded-Proto: https when req.secure is false', () => {
    expect(isHttpsRequest(req({ secure: false, xfp: 'https' }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'HTTPS' }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'https, http' }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: ['https', 'http'] }))).toBe(false);
  });

  it('trusts req.secure regardless of any header value (proxy already resolved it)', () => {
    // When the trusted proxy terminates TLS, Express sets req.secure=true from
    // the trusted X-Forwarded-Proto; the raw header value here is irrelevant.
    expect(isHttpsRequest(req({ secure: true, xfp: 'http' }))).toBe(true);
  });
});
