import {
  signState,
  verifyState,
  buildAuthorizeUrl,
  exchangeCodeForToken,
  type StateClaims,
} from './zendesk-oauth-helpers';

const SECRET = 'test-hmac-secret';
const NOW = 1_700_000_000;

const BASE_CLAIMS: StateClaims = {
  organizationId: 'org-1',
  subdomain: 'acme',
  returnTo: '/settings',
  nonce: 'abc123',
  iat: NOW,
};

describe('signState / verifyState', () => {
  it('roundtrips: verifyState returns the original claims', () => {
    const token = signState(BASE_CLAIMS, SECRET);
    const claims = verifyState(token, SECRET, { maxAgeSec: 600, now: NOW + 1 });
    expect(claims).toMatchObject(BASE_CLAIMS);
  });

  it('throws "state expired" when token is older than maxAgeSec', () => {
    const token = signState({ ...BASE_CLAIMS, iat: NOW }, SECRET);
    expect(() =>
      verifyState(token, SECRET, { maxAgeSec: 600, now: NOW + 601 }),
    ).toThrow('state expired');
  });

  it('throws "signature mismatch" when token is tampered', () => {
    const token = signState(BASE_CLAIMS, SECRET);
    const tampered = token.slice(0, -3) + 'XXX';
    expect(() =>
      verifyState(tampered, SECRET, { maxAgeSec: 600, now: NOW + 1 }),
    ).toThrow('signature mismatch');
  });

  it('throws "malformed state" when there is no dot separator', () => {
    expect(() =>
      verifyState('nodot', SECRET, { maxAgeSec: 600, now: NOW + 1 }),
    ).toThrow('malformed state');
  });

  it('throws "signature mismatch" when verified with the wrong secret', () => {
    const token = signState(BASE_CLAIMS, SECRET);
    expect(() =>
      verifyState(token, 'wrong-secret', { maxAgeSec: 600, now: NOW + 1 }),
    ).toThrow('signature mismatch');
  });
});

describe('buildAuthorizeUrl', () => {
  it('returns a URL pointing at the correct Zendesk subdomain OAuth path', () => {
    const url = buildAuthorizeUrl({
      subdomain: 'acme',
      clientId: 'client-id-1',
      redirectUri: 'https://svc.example.com/connectors/zendesk/callback',
      scopes: 'read write',
      state: 'signed.state',
    });
    expect(url).toContain('acme.zendesk.com/oauth/authorizations/new');
    expect(url).toContain('client_id=client-id-1');
    expect(url).toContain('response_type=code');
    expect(url).toContain('state=signed.state');
  });
});

describe('exchangeCodeForToken', () => {
  it('calls the Zendesk token endpoint and returns the parsed response', async () => {
    const mockResponse = {
      access_token: 'at_123',
      token_type: 'bearer',
      scope: 'read write',
    };
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockResponse),
    });

    const result = await exchangeCodeForToken({
      subdomain: 'acme',
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://svc.example.com/connectors/zendesk/callback',
      code: 'the-code',
      fetchImpl,
    });

    expect(result.access_token).toBe('at_123');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://acme.zendesk.com/oauth/tokens',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('throws when the token endpoint returns a non-2xx status', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({}),
    });

    await expect(
      exchangeCodeForToken({
        subdomain: 'acme',
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'https://svc.example.com/connectors/zendesk/callback',
        code: 'bad-code',
        fetchImpl,
      }),
    ).rejects.toThrow('Zendesk token exchange failed with status 401');
  });
});
