import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { type Connector, ConnectorAuthTypeENUM, type ConnectorInstance } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { DocusignOauthService } from './docusignOauth.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const REDIRECT = 'https://kineticflux.test/connectors/docusign/oauth/callback';
const TOKENS = { access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 28_800 };
const ACCOUNT = { account_id: 'account-1', is_default: true, account_name: 'Acme', base_uri: 'https://na3.docusign.net' };
const INFO = { sub: 'user-1', name: 'Ada', email: 'ada@example.com', accounts: [{ ...ACCOUNT, account_id: 'account-0', is_default: false }, ACCOUNT] };

function build() {
  const connectorRead = { findOne: jest.fn().mockResolvedValue({ connectorId: 'connector-1', vendor: 'docusign' }) } as unknown as Repository<Connector>;
  const save = jest.fn((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: 'new-instance' }));
  const transaction = jest.fn((cb: (em: unknown) => Promise<unknown>) => cb({ find: () => Promise.resolve([]), findOne: () => Promise.resolve(null), create: (_t: unknown, o: unknown) => o, save }));
  const reissue = fakeReissueActive(transaction, { secretRefId: 'new-secret' });
  const events = { sendMessage: jest.fn().mockResolvedValue(undefined), emit: jest.fn() } as unknown as KFEventEmitterV2;
  const claimed = new Set<string>();
  const redis = { set: jest.fn((key: string) => Promise.resolve(claimed.has(key) ? null : (claimed.add(key), 'OK'))) } as unknown as Redis;
  return { svc: new DocusignOauthService(connectorRead, { reissueActive: reissue } as unknown as SecretRefService, events, redis), save, reissue };
}

describe('DocusignOauthService (runner-060-03)', () => {
  const env = { ...process.env };
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;
  let logged: string;

  beforeEach(() => {
    delete process.env.OAUTH_STATE_SECRET;
    Object.assign(process.env, { DOCUSIGN_OAUTH_CLIENT_ID: 'key-1', DOCUSIGN_OAUTH_CLIENT_SECRET: 'secret-1', DOCUSIGN_OAUTH_STATE_SECRET: 's'.repeat(64), DOCUSIGN_OAUTH_REDIRECT_URI: REDIRECT });
    fetchSpy = jest.spyOn(global, 'fetch');
    logged = '';
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void (logged += JSON.stringify(args)));
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  const stateOf = (svc: DocusignOauthService) => new URL(svc.buildAuthorizeUrl(ORG, USER)).searchParams.get('state')!;
  const answers = (tokens: unknown = TOKENS, info: unknown = INFO) => void fetchSpy.mockResolvedValueOnce(Response.json(tokens)).mockResolvedValueOnce(Response.json(info));

  it.each(['DOCUSIGN_OAUTH_CLIENT_ID', 'DOCUSIGN_OAUTH_CLIENT_SECRET', 'DOCUSIGN_OAUTH_STATE_SECRET', 'DOCUSIGN_OAUTH_REDIRECT_URI'])('without %s it says that the sign-in is not set up', async (name) => {
    process.env[name] = '';
    const { svc } = build();
    expect(svc.isConfigured()).toBe(false);
    expect(() => svc.buildAuthorizeUrl(ORG, USER)).toThrow(ServiceUnavailableException);
    await expect(svc.completeCallback('code', 'state')).rejects.toThrow(/not configured the sign-in with DocuSign/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'account.docusign.com', 'production'],
    ['staging', 'account.docusign.com', 'production'],
    ['demo', 'account-d.docusign.com', 'demo'],
  ])('DOCUSIGN_ENVIRONMENT=%s: signs in at %s and stores the connection', async (setting, host, environment) => {
    if (setting === undefined) delete process.env.DOCUSIGN_ENVIRONMENT;
    else process.env.DOCUSIGN_ENVIRONMENT = setting;
    const { svc, save, reissue } = build();
    expect(svc.isConfigured()).toBe(true);
    const url = svc.buildAuthorizeUrl(ORG, USER);
    expect(url).toContain('scope=signature%20extended');
    const { origin, pathname, searchParams } = new URL(url);
    expect(origin + pathname).toBe(`https://${host}/oauth/auth`);
    const { state, ...params } = Object.fromEntries(searchParams);
    expect(params).toEqual({ response_type: 'code', scope: 'signature extended', client_id: 'key-1', redirect_uri: REDIRECT });

    answers();
    const before = Date.now();
    await expect(svc.completeCallback('code-1', state)).resolves.toEqual({ connectorInstanceId: 'new-instance' });

    const [[tokenUrl, token], [infoUrl, info]] = fetchSpy.mock.calls;
    // Neither the secret of our app nor the token goes on to another address.
    expect([token!.redirect, info!.redirect]).toEqual(['error', 'error']);
    expect(tokenUrl).toBe(`https://${host}/oauth/token`);
    expect(new Headers(token!.headers).get('authorization')).toBe(`Basic ${Buffer.from('key-1:secret-1').toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(token!.body as string))).toEqual({ grant_type: 'authorization_code', code: 'code-1' });
    expect(infoUrl).toBe(`https://${host}/oauth/userinfo`);
    expect(new Headers(info!.headers).get('authorization')).toBe('Bearer access-1');

    const secret = JSON.parse((reissue.mock.calls as unknown as [string, { value: string }][])[0][1].value) as Record<string, unknown>;
    expect(secret).toEqual({ accessToken: 'access-1', refreshToken: 'refresh-1', accessTokenExpiresAt: expect.any(Number) as number });
    expect(secret.accessTokenExpiresAt).toBeGreaterThanOrEqual(before + 28_800_000);
    expect(secret.accessTokenExpiresAt).toBeLessThanOrEqual(Date.now() + 28_800_000);
    expect(save.mock.calls[0][0]).toMatchObject({
      name: 'DocuSign — Acme',
      authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2,
      metadata: { environment, accountId: 'account-1', baseUrl: 'https://na3.docusign.net/restapi', userId: 'user-1', accountName: 'Acme' },
    });
  });

  it('the lifetime of the token counts from before the request', async () => {
    const { svc, reissue } = build();
    const state = stateOf(svc);
    let now = Date.now();
    const asked = now;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    fetchSpy.mockImplementationOnce(() => {
      now += 25_000;
      return Promise.resolve(Response.json(TOKENS));
    });
    fetchSpy.mockResolvedValueOnce(Response.json(INFO));
    await svc.completeCallback('code-1', state);
    expect(JSON.parse((reissue.mock.calls as unknown as [string, { value: string }][])[0][1].value)).toMatchObject({ accessTokenExpiresAt: asked + 28_800_000 });
  });

  it('a state works once, and not without its signature', async () => {
    const { svc } = build();
    const state = stateOf(svc);
    await expect(svc.completeCallback('code', `${state}x`)).rejects.toThrow();
    answers();
    await svc.completeCallback('code', state);
    await expect(svc.completeCallback('code', state)).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('takes the only account when none is the default', async () => {
    const { svc, save } = build();
    answers(TOKENS, { ...INFO, accounts: [{ ...ACCOUNT, is_default: false }] });
    await svc.completeCallback('code', stateOf(svc));
    expect(save.mock.calls[0][0]).toMatchObject({ metadata: { accountId: 'account-1' } });
  });

  it.each([
    ['no account', { ...INFO, accounts: [] }, /no default account/],
    ['two accounts without a default', { ...INFO, accounts: [ACCOUNT, ACCOUNT].map((a) => ({ ...a, is_default: false })) }, /no default account/],
    ['no user', { accounts: [ACCOUNT] }, /no default account/],
    ['an address of somebody else', { ...INFO, accounts: [{ ...ACCOUNT, base_uri: 'https://docusign.net.evil.example' }] }, /not known to belong to DocuSign/],
  ])('stores nothing for %s', async (_name, info, message) => {
    const { svc, reissue } = build();
    answers(TOKENS, info);
    await expect(svc.completeCallback('code', stateOf(svc))).rejects.toThrow(message);
    expect(reissue).not.toHaveBeenCalled();
  });

  it.each(['access_token', 'refresh_token'])('stores nothing without %s', async (key) => {
    const { svc, reissue } = build();
    answers({ ...TOKENS, [key]: undefined });
    await expect(svc.completeCallback('code', stateOf(svc))).rejects.toThrow(/did not return both/);
    expect(reissue).not.toHaveBeenCalled();
  });

  it('shows and logs of a refusal the status and the code only', async () => {
    const { svc } = build();
    fetchSpy.mockResolvedValueOnce(Response.json({ error: 'invalid_grant', error_description: 'code-1 with secret-1' }, { status: 400 }));
    const e = (await svc.completeCallback('code-1', stateOf(svc)).catch((err: unknown) => err)) as Error;
    expect(e.message).toMatch(/HTTP 400/);
    expect(logged).toMatch(/400 \(invalid_grant\)/);
    expect(e.message + logged).not.toMatch(/code-1|secret-1/);
  });
});
