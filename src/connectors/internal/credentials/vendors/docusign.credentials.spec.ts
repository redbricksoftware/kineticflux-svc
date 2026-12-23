import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { MaterialiseContext } from '../context.js';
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
    } as unknown as MaterialiseContext;
    return { refresh, update, result: () => Promise.resolve(docusignEntries[0].materialise(ctx)) };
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
});
