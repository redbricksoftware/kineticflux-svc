import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { GustoTokenService, gustoApiBase } from './gustoToken.service.js';

/**
 * GustoTokenService — the two OAuth grants.
 *
 * The assertions that matter beyond wire shape: the vendor's own error text
 * must never reach the caller (it is logged server-side only), submitted
 * secrets must be scrubbed before they are logged, and a refresh response with
 * no replacement token must FAIL rather than quietly return the token Gusto has
 * already invalidated.
 */

type FetchStubResponse = { ok: boolean; status?: number; json: () => Promise<unknown> };
function stubFetch(...responses: FetchStubResponse[]): jest.Mock {
  const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  for (const r of responses) fn.mockResolvedValueOnce({ status: 200, ...r } as unknown as Response);
  global.fetch = fn as unknown as typeof fetch;
  return fn as unknown as jest.Mock;
}
const ORIGINAL_FETCH = global.fetch;

const BASE = {
  clientId: 'gusto-client-id',
  clientSecret: 'gusto-client-secret',
  redirectUri: 'https://kineticflux.test/connectors/gusto/oauth/callback',
};

describe('gustoApiBase', () => {
  it('maps production and demo to their fixed hosts', () => {
    expect(gustoApiBase('production')).toBe('https://api.gusto.com');
    expect(gustoApiBase('demo')).toBe('https://api.gusto-demo.com');
  });

  // The map is CLOSED — an unexpected value must never become part of a hostname.
  it.each([undefined, '', 'staging', 'evil.example.com'])('falls back to production for %p', (value) => {
    expect(gustoApiBase(value)).toBe('https://api.gusto.com');
  });
});

describe('GustoTokenService', () => {
  let svc: GustoTokenService;

  beforeEach(() => {
    svc = new GustoTokenService();
  });
  afterEach(() => {
    global.fetch = ORIGINAL_FETCH;
    jest.restoreAllMocks();
  });

  // ─── exchangeCode ──────────────────────────────────────────────────────────

  describe('exchangeCode', () => {
    it('form-encodes the authorization_code grant against the environment host', async () => {
      const fetchSpy = stubFetch({
        ok: true,
        json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', expires_in: 7200 }),
      });

      const result = await svc.exchangeCode({ environment: 'demo', ...BASE, code: 'the-code' });

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.gusto-demo.com/oauth/token');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
      const body = new URLSearchParams(init.body as string);
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('the-code');
      expect(body.get('client_secret')).toBe('gusto-client-secret');
      expect(result).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresInSec: 7200 });
    });

    it('defaults expiresInSec to the documented 2 hours when the response omits it', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) });
      const result = await svc.exchangeCode({ environment: 'production', ...BASE, code: 'c' });
      expect(result.expiresInSec).toBe(7200);
    });
  });

  // ─── refresh ───────────────────────────────────────────────────────────────

  describe('refresh', () => {
    it('sends the refresh_token grant WITH the redirect URI Gusto requires', async () => {
      const fetchSpy = stubFetch({
        ok: true,
        json: () => Promise.resolve({ access_token: 'at2', refresh_token: 'rt2', expires_in: 7200 }),
      });

      const result = await svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' });

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.gusto.com/oauth/token');
      const body = new URLSearchParams(init.body as string);
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('rt1');
      // Gusto is unusual in requiring redirect_uri on the refresh grant too;
      // omitting it is a 400 that reads like a bad credential.
      expect(body.get('redirect_uri')).toBe(BASE.redirectUri);
      expect(result).toEqual({ accessToken: 'at2', refreshToken: 'rt2', expiresInSec: 7200 });
    });

    // Gusto's refresh token is SINGLE-USE: by the time a response arrives, the
    // submitted token is already dead. Returning it would defer the failure to
    // the next run with a far more confusing message.
    it('FAILS when the response carries no replacement refresh_token', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at2', expires_in: 7200 }) });
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        /refresh_token.*re-authorized/i,
      );
    });

    it('fails when the response carries no access_token', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ refresh_token: 'rt2' }) });
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        /access_token/i,
      );
    });
  });

  // ─── error handling ────────────────────────────────────────────────────────

  describe('error handling', () => {
    it('maps 400/401 to a re-authorize message without echoing the vendor text', async () => {
      stubFetch({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'invalid_grant', error_description: 'SENSITIVE-VENDOR-DETAIL' }),
      });

      const err = await svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toMatch(/must be re-authorized/i);
      // XC-secrets-F2: provider-influenced text is logged, never relayed.
      expect((err as Error).message).not.toContain('SENSITIVE-VENDOR-DETAIL');
    });

    it('maps a 5xx to a generic retry message', async () => {
      stubFetch({ ok: false, status: 503, json: () => Promise.resolve({}) });
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        /returned an error \(503\)/,
      );
    });

    // "Unable to reach …" is the phrase isTransientMintError keys on, which is
    // what turns an IdP blip into a retryable 503 on the resolve path instead of
    // a permanent 400.
    it('phrases a transport failure so the mint-error classifier sees it as transient', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNRESET')) as unknown as typeof fetch;
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        /Unable to reach the Gusto token endpoint/,
      );
    });

    it('scrubs the submitted secrets out of anything a hostile IdP echoes back into the log', async () => {
      // `logger` is a private INSTANCE field, so the spy goes on the instance —
      // the prototype carries no `logger` to intercept.
      const logger = (svc as unknown as { logger: { warn: (m: string) => void } }).logger;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      stubFetch({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error_description: 'bad creds: gusto-client-secret / rt1' }),
      });

      await svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' }).catch(() => undefined);

      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toHaveBeenCalled();
      expect(logged).not.toContain('gusto-client-secret');
      expect(logged).not.toContain('rt1');
      expect(logged).toContain('[redacted]');
    });

    it('handles a non-JSON error body without throwing a parse error', async () => {
      stubFetch({ ok: false, status: 502, json: () => Promise.reject(new Error('not json')) });
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });
});
