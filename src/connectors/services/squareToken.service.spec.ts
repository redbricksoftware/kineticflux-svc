import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { SquareTokenService, squareApiBase, SQUARE_API_VERSION } from './squareToken.service.js';

/**
 * SquareTokenService — the two OAuth grants plus the locations lookup.
 *
 * Square differs from the rest of the fleet in two ways this file pins: the
 * token endpoint takes a JSON body rather than form-encoding, and expiry
 * arrives as an RFC 3339 `expires_at` TIMESTAMP rather than an `expires_in`
 * DURATION.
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
  clientId: 'square-app-id',
  clientSecret: 'square-app-secret',
  redirectUri: 'https://kineticflux.test/connectors/square/oauth/callback',
};

const THIRTY_DAYS_SEC = 30 * 24 * 60 * 60;

describe('squareApiBase', () => {
  it('maps production and sandbox to their fixed hosts', () => {
    expect(squareApiBase('production')).toBe('https://connect.squareup.com');
    expect(squareApiBase('sandbox')).toBe('https://connect.squareupsandbox.com');
  });

  // The map is CLOSED — an unexpected value must never become part of a hostname.
  it.each([undefined, '', 'staging', 'evil.example.com'])('falls back to production for %p', (value) => {
    expect(squareApiBase(value)).toBe('https://connect.squareup.com');
  });
});

describe('SquareTokenService', () => {
  let svc: SquareTokenService;

  beforeEach(() => {
    svc = new SquareTokenService();
  });
  afterEach(() => {
    global.fetch = ORIGINAL_FETCH;
    jest.restoreAllMocks();
  });

  // ─── exchangeCode ──────────────────────────────────────────────────────────

  describe('exchangeCode', () => {
    it('posts a JSON body to the environment-matched token endpoint and returns the merchant id', async () => {
      const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
      const fetchSpy = stubFetch({
        ok: true,
        json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', merchant_id: 'ML1', expires_at: expiresAt }),
      });

      const result = await svc.exchangeCode({ environment: 'sandbox', ...BASE, code: 'the-code' });

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://connect.squareupsandbox.com/oauth2/token');
      const headers = init.headers as Record<string, string>;
      // Square is the one vendor in the fleet whose token endpoint is JSON.
      expect(headers['Content-Type']).toBe('application/json');
      expect(headers['Square-Version']).toBe(SQUARE_API_VERSION);
      const body = JSON.parse(init.body as string) as Record<string, string>;
      expect(body.grant_type).toBe('authorization_code');
      expect(body.code).toBe('the-code');
      expect(body.client_secret).toBe('square-app-secret');

      expect(result.accessToken).toBe('at');
      expect(result.refreshToken).toBe('rt');
      expect(result.merchantId).toBe('ML1');
      expect(result.expiresInSec).toBeGreaterThan(3500);
    });

    it('reports merchantId as undefined when the response omits it', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) });
      const result = await svc.exchangeCode({ environment: 'production', ...BASE, code: 'c' });
      expect(result.merchantId).toBeUndefined();
    });

    it('defaults expiresInSec to 30 days when expires_at is absent', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt' }) });
      const result = await svc.exchangeCode({ environment: 'production', ...BASE, code: 'c' });
      expect(result.expiresInSec).toBe(THIRTY_DAYS_SEC);
    });
  });

  // ─── refresh ───────────────────────────────────────────────────────────────

  describe('refresh', () => {
    it('sends the refresh_token grant without a redirect URI', async () => {
      const fetchSpy = stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at2', refresh_token: 'rt2' }) });
      await svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' });

      const body = JSON.parse((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body as string) as Record<string, string>;
      expect(body.grant_type).toBe('refresh_token');
      expect(body.refresh_token).toBe('rt1');
      expect(body).not.toHaveProperty('redirect_uri');
    });

    // Square's code-flow refresh token is multi-use, so echoing it back is
    // optional and the input is a SAFE fallback (the opposite of Gusto).
    it('falls back to the submitted refresh token when the response omits it', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ access_token: 'at2' }) });
      const result = await svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' });
      expect(result.refreshToken).toBe('rt1');
    });

    it('fails when the response carries no access_token', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({}) });
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        /access_token/i,
      );
    });
  });

  // ─── listLocations ─────────────────────────────────────────────────────────

  describe('listLocations', () => {
    it('reads GET /v2/locations with the bearer and the pinned version', async () => {
      const fetchSpy = stubFetch({
        ok: true,
        json: () => Promise.resolve({ locations: [{ id: 'L1', name: 'Main' }, { id: 'L2', name: 'Second' }] }),
      });

      const result = await svc.listLocations('production', 'at');

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://connect.squareup.com/v2/locations');
      const headers = init.headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer at');
      expect(headers['Square-Version']).toBe(SQUARE_API_VERSION);
      expect(result).toEqual([
        { id: 'L1', name: 'Main' },
        { id: 'L2', name: 'Second' },
      ]);
    });

    it('returns an empty list for a seller with no locations', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ locations: [] }) });
      expect(await svc.listLocations('production', 'at')).toEqual([]);
    });

    it('returns an empty list rather than throwing on a body with no locations array', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({}) });
      expect(await svc.listLocations('production', 'at')).toEqual([]);
    });

    it('drops entries with no usable id', async () => {
      stubFetch({ ok: true, json: () => Promise.resolve({ locations: [{ name: 'No id' }, { id: 'L1' }] }) });
      expect(await svc.listLocations('production', 'at')).toEqual([{ id: 'L1', name: null }]);
    });

    it('throws on a non-2xx so the caller can decide whether to continue', async () => {
      stubFetch({ ok: false, status: 500, json: () => Promise.resolve({}) });
      await expect(svc.listLocations('production', 'at')).rejects.toThrow(BadRequestException);
    });
  });

  // ─── error handling ────────────────────────────────────────────────────────

  describe('error handling', () => {
    it('maps 400/401 to a re-authorize message without echoing the vendor detail', async () => {
      stubFetch({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ errors: [{ category: 'AUTHENTICATION_ERROR', detail: 'SENSITIVE-VENDOR-DETAIL' }] }),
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
    // what turns an IdP blip into a retryable 503 on the resolve path.
    it('phrases a transport failure so the mint-error classifier sees it as transient', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNRESET')) as unknown as typeof fetch;
      await expect(svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' })).rejects.toThrow(
        /Unable to reach the Square token endpoint/,
      );
    });

    it('scrubs the submitted secrets out of anything a hostile IdP echoes back into the log', async () => {
      // `logger` is a private INSTANCE field, so the spy goes on the instance.
      const logger = (svc as unknown as { logger: { warn: (m: string) => void } }).logger;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      stubFetch({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ errors: [{ detail: 'bad creds: square-app-secret / rt1' }] }),
      });

      await svc.refresh({ environment: 'production', ...BASE, refreshToken: 'rt1' }).catch(() => undefined);

      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toHaveBeenCalled();
      expect(logged).not.toContain('square-app-secret');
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
