import type { Connector } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { OUTREACH_SCOPES, OutreachOauthService } from './outreachOauth.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ENV = {
  OUTREACH_OAUTH_CLIENT_ID: 'client-id',
  OUTREACH_OAUTH_CLIENT_SECRET: 'client-secret',
  OUTREACH_OAUTH_STATE_SECRET: 's'.repeat(64),
  OUTREACH_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/outreach/oauth/callback',
};
const tokenWith = (claims: unknown): string => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const ACCESS = tokenWith({ org_user_id: 7, sub: 'Ann@acme.test' });

describe('OutreachOauthService (runner-104-03)', () => {
  const envBefore = { ...process.env };
  let answer: { status: number; body: unknown };
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    Object.assign(process.env, ENV);
    answer = { status: 200, body: { access_token: ACCESS, refresh_token: 'refresh', expires_in: 7200, scope: 'prospects.all users.read' } };
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status })));
  });
  afterEach(() => {
    process.env = { ...envBefore };
    jest.restoreAllMocks();
  });

  function build() {
    const saved: Array<Record<string, unknown>> = [];
    const em = { find: () => Promise.resolve([]), create: (_type: unknown, row: object) => row, save: (row: Record<string, unknown>) => Promise.resolve((saved.push(row), { ...row, connectorInstanceId: 'ci-1' })) };
    const reissueActive = fakeReissueActive(
      jest.fn((work: (em: unknown) => Promise<unknown>) => work(em)),
      { secretRefId: 'sr-1' },
    );
    const nonces = new Set<string>();
    const redis = { set: (key: string) => Promise.resolve(nonces.has(key) ? null : (nonces.add(key), 'OK')) };
    const connectorRead = { findOne: () => Promise.resolve({ connectorId: 'c-1', vendor: 'outreach' }) };
    const svc = new OutreachOauthService(connectorRead as unknown as Repository<Connector>, { reissueActive } as unknown as SecretRefService, { emit: jest.fn() } as unknown as KFEventEmitterV2, redis as unknown as Redis);
    const warn = jest.spyOn((svc as unknown as { logger: { warn: (text: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    const state = () => new URL(svc.buildAuthorizeUrl(ORG, USER)).searchParams.get('state')!;
    return { svc, saved, reissueActive: reissueActive as unknown as jest.Mock, warn, state };
  }

  it('sends the user to Outreach, with the scopes separated as in its documentation', () => {
    const url = build().svc.buildAuthorizeUrl(ORG, USER);
    expect(url).toMatch(/^https:\/\/api\.outreach\.io\/oauth\/authorize\?/);
    expect(url).toContain(`scope=${OUTREACH_SCOPES.join('+')}`);
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ client_id: 'client-id', redirect_uri: ENV.OUTREACH_OAUTH_REDIRECT_URI, response_type: 'code' });
  });

  it('stores both tokens and the expiry, for the account that signed in', async () => {
    const { svc, saved, reissueActive, state } = build();
    const before = Date.now();
    await expect(svc.completeCallback('the-code', state())).resolves.toEqual({ connectorInstanceId: 'ci-1' });

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.outreach.io/oauth/token');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(Object.fromEntries(new URLSearchParams(init!.body as string))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: ENV.OUTREACH_OAUTH_REDIRECT_URI,
      client_id: 'client-id',
      client_secret: 'client-secret',
    });

    const [organizationId, secret] = reissueActive.mock.calls[0] as [string, { name: string; value: string }];
    expect(organizationId).toBe(ORG);
    const { accessTokenExpiresAt, ...tokens } = JSON.parse(secret.value) as Record<string, unknown>;
    expect(tokens).toEqual({ accessToken: ACCESS, refreshToken: 'refresh' });
    expect(accessTokenExpiresAt).toBeGreaterThanOrEqual(before + 7_200_000);
    expect(saved).toEqual([expect.objectContaining({ organizationId: ORG, name: 'Outreach — Ann@acme.test', authType: 'API_KEY', metadata: { grantedScopes: ['prospects.all', 'users.read'], oauthAccountId: '7:ann@acme.test' } })]);
  });

  it.each([
    ['no refresh token', { status: 200, body: { access_token: ACCESS } }],
    ['a refusal', { status: 400, body: { error: 'invalid_grant', error_description: 'secret detail' } }],
    ['no JSON object', { status: 200, body: null }],
  ])('%s: nothing is stored, and the text of Outreach is not repeated', async (_name, given) => {
    answer = given;
    const { svc, reissueActive, state, warn } = build();
    const error: unknown = await svc.completeCallback('c', state()).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 400, response: { code: 'OUTREACH_OAUTH_EXCHANGE_FAILED' } });
    expect(JSON.stringify([error, warn.mock.calls])).not.toContain('secret detail');
    expect(reissueActive).not.toHaveBeenCalled();
  });

  it.each([
    ['no address', tokenWith({ org_user_id: 7, email: 'ann@acme.test' }), 'org_user_id, email'],
    ['no number', tokenWith({ sub: 'ann@acme.test' }), 'sub'],
    ['a token that is no JWT', 'opaque', 'none'],
  ])('%s: refused, and our log has the names of the claims only', async (_name, access_token, names) => {
    answer.body = { access_token, refresh_token: 'refresh' };
    const { svc, reissueActive, state, warn } = build();
    await expect(svc.completeCallback('c', state())).rejects.toMatchObject({ response: { code: 'OUTREACH_OAUTH_NO_ACCOUNT_ID' } });
    expect(warn.mock.calls.flat().join()).toMatch(new RegExp(`Its claims: ${names}$`));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ann@');
    expect(reissueActive).not.toHaveBeenCalled();
  });

  it('a state counts once', async () => {
    const { svc, state } = build();
    const used = state();
    await svc.completeCallback('c', used);
    await expect(svc.completeCallback('c', used)).rejects.toMatchObject({ status: 400 });
  });

  it.each(Object.keys(ENV))('is not offered without %s', (name) => {
    delete process.env[name];
    const { svc } = build();
    expect(svc.isConfigured()).toBe(false);
    expect(() => svc.buildAuthorizeUrl(ORG, USER)).toThrow(expect.objectContaining({ status: 503 }) as Error);
  });
});
