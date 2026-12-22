import { BadRequestException } from '@nestjs/common';
import { MondayTokenService, MONDAY_TOKEN_URL, MONDAY_AUTHORIZE_URL } from './mondayToken.service.js';

/**
 * MondayTokenService — the single OAuth grant.
 *
 * monday has NO refresh grant (its access tokens are permanent), so unlike the
 * other token services there is exactly one code path. The assertions that
 * matter beyond wire shape: the vendor's own error text must never reach the
 * caller (it is logged server-side only), the submitted client secret must be
 * scrubbed before it is logged, and monday's habit of reporting some failures
 * as HTTP 200 with no `access_token` must FAIL rather than yield an envelope
 * carrying `undefined`.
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
  clientId: 'monday-client-id',
  clientSecret: 'monday-client-secret',
  code: 'auth-code-123',
  redirectUri: 'https://kineticflux.test/connectors/monday/oauth/callback',
};

describe('monday auth endpoints', () => {
  // Fixed constants, never interpolated — monday has no per-tenant auth
  // subdomain, so there is no value here an attacker could influence.
  it('are pinned to monday.com hosts over https', () => {
    expect(MONDAY_AUTHORIZE_URL).toBe('https://auth.monday.com/oauth2/authorize');
    expect(MONDAY_TOKEN_URL).toBe('https://auth.monday.com/oauth2/token');
  });
});

describe('MondayTokenService', () => {
  let svc: MondayTokenService;

  beforeEach(() => {
    svc = new MondayTokenService();
  });
  afterEach(() => {
    global.fetch = ORIGINAL_FETCH;
    jest.restoreAllMocks();
  });

  describe('exchangeCode', () => {
    it('form-encodes the authorization_code grant against the fixed token host', async () => {
      const fetchMock = stubFetch({ ok: true, json: async () => ({ access_token: 'at-1', token_type: 'Bearer', scope: 'boards:read webhooks:write' }) });

      const result = await svc.exchangeCode(BASE);

      expect(result).toEqual({ accessToken: 'at-1', scope: 'boards:read webhooks:write' });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(MONDAY_TOKEN_URL);
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');

      // Client credentials go in the BODY, not HTTP Basic (monday's documented shape).
      const body = new URLSearchParams(init.body as string);
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe(BASE.code);
      expect(body.get('redirect_uri')).toBe(BASE.redirectUri);
      expect(body.get('client_id')).toBe(BASE.clientId);
      expect(body.get('client_secret')).toBe(BASE.clientSecret);
      expect((init.headers as Record<string, string>)['Authorization']).toBeUndefined();
    });

    it('returns scope=null when monday omits or empties the scope field', async () => {
      stubFetch({ ok: true, json: async () => ({ access_token: 'at-1', token_type: 'Bearer' }) });
      await expect(svc.exchangeCode(BASE)).resolves.toEqual({ accessToken: 'at-1', scope: null });

      stubFetch({ ok: true, json: async () => ({ access_token: 'at-1', scope: '' }) });
      await expect(svc.exchangeCode(BASE)).resolves.toEqual({ accessToken: 'at-1', scope: null });
    });

    it('has no refresh method — monday issues no refresh token', () => {
      // Pins the vendor fact structurally. If monday ever starts expiring
      // tokens this test is the tripwire that says the materialiser needs a
      // gate too, rather than a refresh silently appearing on one side only.
      expect((svc as unknown as Record<string, unknown>).refresh).toBeUndefined();
    });

    it('never returns a refreshToken or expiry field in the result', async () => {
      stubFetch({ ok: true, json: async () => ({ access_token: 'at-1', refresh_token: 'rt-unexpected', expires_in: 3600, scope: 'boards:read' }) });
      const result = await svc.exchangeCode(BASE);
      // Even if monday's response grew these fields, the result is a projection
      // — nothing downstream should start persisting a token it cannot redeem.
      expect(Object.keys(result).sort()).toEqual(['accessToken', 'scope']);
      expect(JSON.stringify(result)).not.toContain('rt-unexpected');
    });

    // ─── failure paths ──────────────────────────────────────────────────────

    it('throws a sanitized 400 on a 400/401 from the token endpoint', async () => {
      stubFetch({ ok: false, status: 401, json: async () => ({ error: 'invalid_client', error_description: 'bad client secret monday-client-secret' }) });

      await expect(svc.exchangeCode(BASE)).rejects.toThrow(BadRequestException);
    });

    it('does NOT leak the vendor error text to the caller', async () => {
      stubFetch({ ok: false, status: 400, json: async () => ({ error_description: 'VENDOR-INTERNAL-DETAIL-xyz' }) });

      // Inspect the thrown value directly rather than via `rejects.not.toThrow`,
      // which passes for any rejection and would not discriminate here.
      const err = await svc.exchangeCode(BASE).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      const serialized = `${(err as Error).message} ${JSON.stringify((err as BadRequestException).getResponse())}`;
      expect(serialized).not.toContain('VENDOR-INTERNAL-DETAIL-xyz');
      expect(serialized).toContain('must be re-authorized');
    });

    it('scrubs the client secret out of the server-side log line', async () => {
      const warn = jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
      // A misconfigured or hostile IdP echoing the submitted secret back must
      // not turn a log line into a credential disclosure.
      stubFetch({ ok: false, status: 400, json: async () => ({ error_description: `rejected secret ${BASE.clientSecret}` }) });

      await expect(svc.exchangeCode(BASE)).rejects.toThrow(BadRequestException);

      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain(BASE.clientSecret);
      expect(logged).toContain('[redacted]');
    });

    it('classifies a non-4xx vendor status as a retryable-shaped error, not a re-authorize', async () => {
      stubFetch({ ok: false, status: 503, json: async () => ({}) });
      await expect(svc.exchangeCode(BASE)).rejects.toThrow(/returned an error \(503\)/);
    });

    it('reports an unreachable token endpoint with the transient-classified phrase', async () => {
      const fn = jest.fn<Promise<Response>, Parameters<typeof fetch>>().mockRejectedValueOnce(new Error('ECONNRESET'));
      global.fetch = fn as unknown as typeof fetch;
      // "Unable to reach …" is what isTransientMintError keys on — a momentary
      // IdP blip must surface as retryable rather than a permanent failure.
      await expect(svc.exchangeCode(BASE)).rejects.toThrow(/Unable to reach the monday.com token endpoint/);
    });

    it('FAILS when monday answers HTTP 200 with no access_token', async () => {
      // monday reports some failures this way. Returning an envelope carrying
      // `undefined` here would defer the failure to the first API call with a
      // far more confusing message.
      stubFetch({ ok: true, json: async () => ({ error: 'invalid_grant' }) });
      await expect(svc.exchangeCode(BASE)).rejects.toThrow(/did not include an access_token/);
    });

    it('FAILS when the token response body is not JSON at all', async () => {
      stubFetch({
        ok: true,
        json: async () => {
          throw new Error('not json');
        },
      });
      await expect(svc.exchangeCode(BASE)).rejects.toThrow(/did not include an access_token/);
    });
  });
});
