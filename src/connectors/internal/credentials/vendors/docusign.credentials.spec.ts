import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import { ReconnectException } from '../helpers.js';
import { TransientMintError } from '../../mintErrorClassifier.js';
import { docusignEntries } from './docusign.credentials.js';

describe('docusign credentials (runner-060-03)', () => {
  const env = { ...process.env };
  beforeEach(() => void Object.assign(process.env, { DOCUSIGN_OAUTH_CLIENT_ID: 'key-1', DOCUSIGN_OAUTH_CLIENT_SECRET: 'secret-1' }));
  afterEach(() => {
    process.env = { ...env };
  });

  function run(metadata: Record<string, unknown> | null, accessTokenExpiresAt = Date.now()) {
    const refresh = jest.fn().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 28_800 });
    const update = jest.fn().mockResolvedValue(undefined);
    const ctx = {
      connectorInstanceId: 'inst-1',
      instance: { organizationId: 'org-1', metadata },
      secretRef: { secretRefId: 'ref-1' },
      parsed: { accessToken: 'old-access', refreshToken: 'old-refresh', accessTokenExpiresAt },
      deps: { logger: { warn: jest.fn(), error: jest.fn() }, secretRefService: { update }, oauthRefreshToken: { refresh } },
    } as unknown as RenewingMaterialiseContext;
    return { refresh, update, ctx, result: () => Promise.resolve(docusignEntries[0].materialise(ctx)) };
  }
  const metadata = { accountId: 'account-1', baseUrl: 'https://na3.docusign.net/restapi' };

  it.each([
    ['production', 'docusign'],
    ['demo', 'docusign-demo'],
  ])('an ended token is renewed where the %s account is, and the new pair is stored', async (environment, vendor) => {
    const { refresh, update, result } = run({ ...metadata, environment });
    await expect(result()).resolves.toEqual({ authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2, creds: { ...metadata, accessToken: 'new-access' } });
    expect(refresh).toHaveBeenCalledWith(vendor, { clientId: 'key-1', clientSecret: 'secret-1', refreshToken: 'old-refresh' });
    expect(JSON.parse((update.mock.calls as [string, string, { value: string }][])[0][2].value)).toMatchObject({ accessToken: 'new-access', refreshToken: 'new-refresh' });
  });

  it('a valid token is used', async () => {
    const { refresh, result } = run({ ...metadata, environment: 'production' }, Date.now() + 3_600_000);
    await expect(result()).resolves.toMatchObject({ creds: { accessToken: 'old-access' } });
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([{ accountId: 'account-1' }, { baseUrl: metadata.baseUrl }, { ...metadata, baseUrl: 'https://evil.example/restapi' }, null])('the token goes to no address but one of DocuSign: %j', async (bad) => {
    const { refresh, result } = run(bad);
    await expect(result()).rejects.toThrow(/Connect it again/);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses the renewal', { refresh: () => Promise.reject(new Error('DocuSign refused to renew the access token')) }],
    ['gave no refresh token', { parsed: { refreshToken: undefined } }],
  ])('the user has to reconnect, not to enter anything, when DocuSign %s', async (_name, how) => {
    const { refresh, ctx, result } = run({ ...metadata, environment: 'production' });
    if ('refresh' in how) refresh.mockImplementation(how.refresh);
    else Object.assign(ctx.parsed, how.parsed);
    const e = (await result().catch((err: unknown) => err)) as ReconnectException;
    expect(e).toBeInstanceOf(ReconnectException);
    expect(e.forUser).toMatch(/Reconnect it through the sign-in page of DocuSign/);
    expect(e.forUser).not.toMatch(/enter/i);
  });

  it('DocuSign that is not reached is tried again', async () => {
    const { refresh, result } = run({ ...metadata, environment: 'production' });
    refresh.mockRejectedValue(new TransientMintError('Unable to reach it'));
    await expect(result()).rejects.toMatchObject({ status: 503 });
  });

  it('the run goes on when the new pair could not be stored', async () => {
    const { update, result } = run({ ...metadata, environment: 'production' });
    update.mockRejectedValue(new Error('vault down'));
    await expect(result()).resolves.toMatchObject({ creds: { accessToken: 'new-access' } });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('the lifetime of the new token counts from before the request', async () => {
    const { refresh, update, result } = run({ ...metadata, environment: 'production' }, 0);
    let now = 1_000_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    refresh.mockImplementation(() => {
      now += 25_000;
      return Promise.resolve({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 100 });
    });
    await result();
    clock.mockRestore();
    expect(JSON.parse((update.mock.calls as [string, string, { value: string }][])[0][2].value)).toMatchObject({ accessTokenExpiresAt: 1_100_000 });
  });
});
