import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { GoogleTokenService } from './googleToken.service.js';
import { GustoTokenService } from './gustoToken.service.js';
import { JiraTokenService } from './jiraToken.service.js';
import { MicrosoftTokenService } from './microsoftToken.service.js';
import { MondayTokenService } from './mondayToken.service.js';
import { isSignInEnded } from '../internal/mintErrorClassifier.js';
import { OauthRefreshTokenService, type OauthRefreshVendor } from './oauthRefreshToken.service.js';
import { PaypalTokenService } from './paypalToken.service.js';
import { QuickbooksTokenService } from './quickbooksToken.service.js';
import { SquareTokenService } from './squareToken.service.js';
import { XeroTokenService } from './xeroToken.service.js';
import { ZohoTokenService } from './zohoToken.service.js';
import { ZoomTokenService } from './zoomToken.service.js';

const app = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' };
const redirectUri = 'https://app.invalid/callback';

const REFRESH_VENDORS: OauthRefreshVendor[] = ['airtable', 'linear', 'docusign', 'ringcentral', 'adroll', 'outreach', 'pinterest', 'linkedin'];

const CALLS: Record<string, () => Promise<unknown>> = {
  google: () => new GoogleTokenService().refresh(app),
  gusto: () => new GustoTokenService().refresh({ ...app, environment: 'demo', redirectUri }),
  jira: () => new JiraTokenService().refresh(app),
  microsoft: () => new MicrosoftTokenService().refresh({ ...app, tenantId: 'tenant', scope: 'scope' }),
  monday: () => new MondayTokenService().exchangeCode({ clientId: 'id', clientSecret: 'secret', code: 'code', redirectUri }),
  paypal: () => new PaypalTokenService().mintToken('sandbox', 'id', 'secret'),
  quickbooks: () => new QuickbooksTokenService().refresh(app),
  square: () => new SquareTokenService().refresh({ ...app, environment: 'sandbox' }),
  xero: () => new XeroTokenService().refresh(app),
  zoho: () => new ZohoTokenService({ get: () => Promise.resolve(null) } as never).mintAndCache('ci', 'id', 'secret', 'refresh', 'com'),
  zoom: () => new ZoomTokenService().refresh(app),
};

describe('a token endpoint that is down for a moment gives 503, so that the run is tried again (svc-030-07, svc-032-04)', () => {
  let fetchMock: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  describe.each(Object.entries(CALLS))('%s', (_vendor, call) => {
    it.each([500, 503, 429])('HTTP %d', async (status) => {
      fetchMock.mockResolvedValue(new Response('{}', { status }));
      await expect(call()).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('no answer', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));
      await expect(call()).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('a refusal stays a 400', async () => {
      fetchMock.mockResolvedValue(new Response('{"error":"invalid_grant"}', { status: 400 }));
      await expect(call()).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // Those of SignInRenewalSchedule: a refusal for another reason can be a mistake of ours, and ends (D125).
  it.each(['google', 'jira', 'microsoft', 'quickbooks', 'xero', 'zoom', ...REFRESH_VENDORS])('%s: only invalid_grant says that the sign-in is over', async (vendor) => {
    const call = CALLS[vendor] ?? (() => new OauthRefreshTokenService().refresh(vendor as OauthRefreshVendor, app));
    for (const [status, error, isOver] of [
      [400, 'invalid_grant', true],
      [403, 'invalid_grant', true],
      [401, 'invalid_client', false],
      [400, 'invalid_request', false],
    ] as const) {
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ error }), { status }));
      const err: unknown = await call().catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(isSignInEnded(err)).toBe(isOver);
    }
  });
});
