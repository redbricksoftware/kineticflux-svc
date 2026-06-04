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

  it('is true when X-Forwarded-Proto is https (terminating LB, behind trust proxy)', () => {
    expect(isHttpsRequest(req({ secure: false, xfp: 'https' }))).toBe(true);
  });

  it('honors the leftmost (client-facing) proto when the header is a comma list', () => {
    expect(isHttpsRequest(req({ secure: false, xfp: 'https, http' }))).toBe(true);
    expect(isHttpsRequest(req({ secure: false, xfp: 'http, https' }))).toBe(false);
  });

  it('handles a header delivered as an array (multiple hops)', () => {
    expect(isHttpsRequest(req({ secure: false, xfp: ['https', 'http'] }))).toBe(true);
  });

  it('is false on a genuine plain-http request (local dev) — no Secure flag', () => {
    expect(isHttpsRequest(req({ secure: false }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'http' }))).toBe(false);
  });

  it('is case-insensitive on the proto value', () => {
    expect(isHttpsRequest(req({ secure: false, xfp: 'HTTPS' }))).toBe(true);
  });
});
