import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import nock from 'nock';
import { classifyMeteringError, isPermanentTokenSvcError, meterRefusalOf } from '../tokenSvcErrorClass.js';
import { TokenSvcClientService } from './token-svc-client.service.js';

const BASE = 'http://token-svc.test';
const ORG = '11111111-1111-4111-8111-111111111111';
const settings: Record<string, string> = { TOKEN_SVC_BASE_URL: BASE, TOKEN_SVC_ADMIN_KEY: 'admin-test-key' };
let client: TokenSvcClientService;
let errors: jest.SpyInstance;

beforeAll(() => nock.disableNetConnect());
afterAll(() => nock.enableNetConnect());
beforeEach(() => {
  client = new TokenSvcClientService({ get: (name: string) => settings[name] } as unknown as ConfigService);
  errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  nock.cleanAll();
  jest.restoreAllMocks();
});

const usage = () => client.recordUsageAdmin({ orgId: ORG, name: 'n', occurredAt: '2026-12-30T00:00:00.000Z', llm: 'anthropic', model: 'm', inputTokens: '1', outputTokens: '1', idempotencyKey: 'k', payer: { source: 'PLATFORM' } });
const meterEvent = () => client.recordMeterEventAdmin({ orgId: ORG, meterSlug: 'flow-compute', quantity: '1', occurredAt: '2026-12-30T00:00:00.000Z', idempotencyKey: 'k' });

describe('a 2xx that is not an answer of token-svc', () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['usage', usage],
    ['a meter event', meterEvent],
    ['a credit check', () => client.creditCheck(ORG)],
    ['a credit reservation', () => client.reserveCredits(ORG, '1')],
  ];
  const bodies: Array<[string, nock.Body]> = [
    ['a page of a proxy', '<html>Sign in</html>'],
    ['nothing', ''],
    ['an empty object', {}],
    ['a list', []],
  ];
  it.each(calls.flatMap(([what, call]) => bodies.map(([body, content]) => [what, body, call, content] as const)))('%s: %s is an outage, so that nothing is lost and no gate opens', async (_what, _body, call, content) => {
    nock(BASE)
      .post(/^\/v1\/admin\//)
      .reply(200, content);
    const error: unknown = await call().then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ status: 502 });
    expect(isPermanentTokenSvcError(error)).toBe(false);
    expect(meterRefusalOf(error)).toBeNull();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('TOKEN_SVC_BASE_URL'));
  });
});

describe('a refused admin key', () => {
  it('is named in the log once a minute, and the usage counts as not sent', async () => {
    nock(BASE).persist().post('/v1/admin/usage').reply(401, { message: 'Invalid admin key' });
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const named = () => errors.mock.calls.filter(([line]) => String(line).includes('TOKEN_SVC_ADMIN_KEY is refused')).length;
    const error: unknown = await usage().catch((err: unknown) => err);
    expect(isPermanentTokenSvcError(error)).toBe(false);
    expect(classifyMeteringError(error)).toBeDefined();
    await usage().catch(() => undefined);
    expect(named()).toBe(1);
    now.mockReturnValue(1_000_000 + 60_000);
    await usage().catch(() => undefined);
    expect(named()).toBe(2);
    expect(errors.mock.calls.flat().join()).not.toContain('admin-test-key');
  });

  it('is named when it lacks a right', async () => {
    nock(BASE).get('/v1/admin/meters').reply(403, { message: 'Missing required permission(s): catalog:write' });
    await expect(client.adminGet('/v1/admin/meters')).rejects.toMatchObject({ status: 403 });
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('catalog:write'));
  });

  it('is not blamed for an inactive organization, nor for the key of an organization', async () => {
    nock(BASE).post('/v1/admin/meter-events').reply(403, { message: 'organization is not active' });
    nock(BASE).get('/v1/usage').reply(401, { message: 'Invalid API key' });
    await expect(meterEvent()).rejects.toMatchObject({ status: 403 });
    await expect(client.orgGet('/v1/usage', 'org-key')).rejects.toMatchObject({ status: 401 });
    expect(errors).not.toHaveBeenCalled();
  });
});
