import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ReconnectException } from './helpers.js';
import { isSignInEnded, SignInEndedException, TransientMintError } from '../mintErrorClassifier.js';
import type { RenewingMaterialiseContext } from './context.js';
import { refreshedAccessToken, refreshedTokenUntil } from './refreshedAccessToken.js';

const MINUTE = 60 * 1000;

function ctxOf(parsed: Record<string, unknown>, ageDays = 0) {
  const refresh = jest.fn().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 3600 });
  const update = jest.fn().mockResolvedValue(undefined);
  const logger = { warn: jest.fn(), error: jest.fn() };
  const ctx = {
    connectorInstanceId: 'inst-1',
    instance: { organizationId: 'org-1' },
    secretRef: { secretRefId: 'ref-1', standardFields: { updatedDate: new Date(Date.now() - ageDays * 24 * 60 * MINUTE) } },
    parsed: { accessToken: 'old-access', refreshToken: 'old-refresh', ...parsed },
    deps: { logger, secretRefService: { update }, oauthRefreshToken: { refresh }, jiraToken: { refresh }, quickbooksToken: { refresh }, xeroToken: { refresh }, zoomToken: { refresh } },
  } as unknown as RenewingMaterialiseContext;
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

  it('the lifetime counts from before the request (svc-1008-07)', async () => {
    const asked = Date.now();
    let now = asked;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const { ctx, refresh, update } = ctxOf({});
    refresh.mockImplementation(() => {
      now += 25_000;
      return Promise.resolve({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresInSec: 3600 });
    });
    await refreshedAccessToken('airtable', ctx);
    clock.mockRestore();
    const [, , { value }] = update.mock.calls[0] as [string, string, { value: string }];
    expect(JSON.parse(value)).toMatchObject({ accessTokenExpiresAt: asked + 60 * MINUTE });
  });

  it('a vendor that cannot be reached gives 503, so the run is tried again', async () => {
    const { ctx, refresh, update } = ctxOf({});
    refresh.mockRejectedValue(new TransientMintError('Airtable token endpoint returned HTTP 502'));
    await expect(refreshedAccessToken('airtable', ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(update).not.toHaveBeenCalled();
  });

  it('says whether the sign-in is over or the renewal was refused for another reason (D125)', async () => {
    for (const [refusal, isOver] of [
      [new SignInEndedException('over'), true],
      [new BadRequestException('our app'), false],
    ] as const) {
      const { ctx, refresh } = ctxOf({});
      refresh.mockRejectedValue(refusal);
      const err: unknown = await refreshedAccessToken('airtable', ctx).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(ReconnectException);
      expect(isSignInEnded(err)).toBe(isOver);
    }
  });

  it.each([
    ['linkedin', {}, 59, 'old-access'],
    ['linkedin', {}, 61, 'refused'],
    ['linkedin', { accessTokenExpiresAt: 1 }, 1, 'refused'],
    ['pinterest', {}, 29, 'old-access'],
    ['pinterest', {}, 31, 'refused'],
    ['airtable', {}, 0, 'refused'],
  ] as const)('%s refuses the refresh token, %o is known of the access token, which was stored %s days ago: %s (svc-1030-01)', async (vendor, parsed, ageDays, expected) => {
    Object.assign(process.env, { LINKEDIN_OAUTH_CLIENT_ID: 'id', LINKEDIN_OAUTH_CLIENT_SECRET: 's', PINTEREST_OAUTH_CLIENT_ID: 'id', PINTEREST_OAUTH_CLIENT_SECRET: 's' });
    const { ctx, refresh, update } = ctxOf(parsed, ageDays);
    refresh.mockRejectedValue(new BadRequestException('invalid_request'));
    expect(await refreshedAccessToken(vendor, ctx).catch((err: unknown) => (err instanceof ReconnectException ? 'refused' : err))).toBe(expected);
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

  it.each(['jira', 'quickbooks', 'xero', 'zoom', 'adroll'] as const)('%s: a token that is still good is used again, one that ends soon is renewed with the app of this deployment (svc-031-03, svc-031-05, svc-032-08, svc-032-09)', async (vendor) => {
    const prefix = vendor === 'adroll' ? 'ADROLL' : `${vendor.toUpperCase()}_OAUTH`;
    process.env[`${prefix}_CLIENT_ID`] = 'id-2';
    process.env[`${prefix}_CLIENT_SECRET`] = 'secret-2';
    const good = ctxOf({ accessTokenExpiresAt: Date.now() + 25 * MINUTE });
    await expect(refreshedAccessToken(vendor, good.ctx)).resolves.toBe('old-access');
    expect(good.refresh).not.toHaveBeenCalled();

    const ending = ctxOf({ accessTokenExpiresAt: Date.now() + 15 * MINUTE });
    await expect(refreshedAccessToken(vendor, ending.ctx)).resolves.toBe('new-access');
    expect(ending.refresh).toHaveBeenCalledTimes(1);
    expect((ending.refresh.mock.calls as unknown[][])[0].at(-1)).toEqual({ clientId: 'id-2', clientSecret: 'secret-2', refreshToken: 'old-refresh' });
  });

  it.each([
    ['until svc may renew it, which ends it', 8, 'id', 'old-access', 3],
    ['a new one the same', 4, 'id', 'new-access', 55],
    ['until its end when svc cannot renew it', 4, '', 'old-access', 4],
  ])('says how long a token of RingCentral is good: %s (runner-014-02)', async (_name, minutes, clientId, accessToken, good) => {
    Object.assign(process.env, { RINGCENTRAL_OAUTH_CLIENT_ID: clientId, RINGCENTRAL_OAUTH_CLIENT_SECRET: 'secret' });
    const now = Date.now();
    const until = await refreshedTokenUntil('ringcentral', ctxOf({ accessTokenExpiresAt: now + minutes * MINUTE }).ctx);
    expect(until.accessToken).toBe(accessToken);
    expect(Math.round((Date.parse(until.expiresAt ?? '') - now) / MINUTE)).toBe(good);
  });

  it('RingCentral ends the old token at once, so it is renewed late', async () => {
    process.env.RINGCENTRAL_OAUTH_CLIENT_ID = 'id';
    process.env.RINGCENTRAL_OAUTH_CLIENT_SECRET = 'secret';
    await expect(refreshedAccessToken('ringcentral', ctxOf({ accessTokenExpiresAt: Date.now() + 6 * MINUTE }).ctx)).resolves.toBe('old-access');
    await expect(refreshedAccessToken('ringcentral', ctxOf({ accessTokenExpiresAt: Date.now() + 4 * MINUTE }).ctx)).resolves.toBe('new-access');
  });
});
