import { ServiceUnavailableException } from '@nestjs/common';
import { TransientMintError } from '../mintErrorClassifier.js';
import type { MaterialiseContext } from './context.js';
import { refreshedAccessToken } from './refreshedAccessToken.js';

const MINUTE = 60 * 1000;

function ctxOf(parsed: Record<string, unknown>) {
  const refresh = jest.fn().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 3600 });
  const update = jest.fn().mockResolvedValue(undefined);
  const logger = { warn: jest.fn(), error: jest.fn() };
  const ctx = {
    connectorInstanceId: 'inst-1',
    instance: { organizationId: 'org-1' },
    secretRef: { secretRefId: 'ref-1' },
    parsed: { accessToken: 'old-access', refreshToken: 'old-refresh', ...parsed },
    deps: { logger, secretRefService: { update }, oauthRefreshToken: { refresh } },
  } as unknown as MaterialiseContext;
  return { ctx, refresh, update, logger };
}

describe('refreshedAccessToken', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.AIRTABLE_OAUTH_CLIENT_ID = 'id';
    process.env.AIRTABLE_OAUTH_CLIENT_SECRET = 'secret';
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it('keeps a token that outlives the time a run may hold it', async () => {
    const { ctx, refresh } = ctxOf({ accessTokenExpiresAt: Date.now() + 25 * MINUTE });
    await expect(refreshedAccessToken('airtable', ctx)).resolves.toBe('old-access');
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['is about to expire', { accessTokenExpiresAt: Date.now() + 15 * MINUTE }],
    ['has no known expiry', {}],
  ])('renews a token that %s and stores the new pair', async (_name, parsed) => {
    const { ctx, refresh, update } = ctxOf(parsed);
    await expect(refreshedAccessToken('airtable', ctx)).resolves.toBe('new-access');
    expect(refresh).toHaveBeenCalledWith('airtable', { clientId: 'id', clientSecret: 'secret', refreshToken: 'old-refresh' });
    const [org, ref, patch] = update.mock.calls[0] as [string, string, { value: string }];
    expect([org, ref]).toEqual(['org-1', 'ref-1']);
    const stored = JSON.parse(patch.value) as Record<string, unknown>;
    expect(stored).toMatchObject({ accessToken: 'new-access', refreshToken: 'new-refresh' });
    expect(stored.accessTokenExpiresAt).toBeGreaterThan(Date.now() + 59 * MINUTE);
  });

  it('a vendor that cannot be reached gives 503, so the run is tried again', async () => {
    const { ctx, refresh, update } = ctxOf({});
    refresh.mockRejectedValue(new TransientMintError('Airtable token endpoint returned HTTP 502'));
    await expect(refreshedAccessToken('airtable', ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(update).not.toHaveBeenCalled();
  });

  it('a failed write does not fail the run, but is an error in the log', async () => {
    const { ctx, update, logger } = ctxOf({});
    update.mockRejectedValue(new Error('vault down'));
    await expect(refreshedAccessToken('airtable', ctx)).resolves.toBe('new-access');
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('serves the stored token when the deployment has no OAuth client', async () => {
    delete process.env.AIRTABLE_OAUTH_CLIENT_SECRET;
    const { ctx, refresh } = ctxOf({});
    await expect(refreshedAccessToken('airtable', ctx)).resolves.toBe('old-access');
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(['accessToken', 'refreshToken'])('refuses a secret without %s', async (key) => {
    const { ctx } = ctxOf({ [key]: '' });
    await expect(refreshedAccessToken('airtable', ctx)).rejects.toThrow(`missing ${key}`);
  });
});
