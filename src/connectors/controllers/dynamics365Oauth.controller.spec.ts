import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import type { Request, Response } from 'express';
import type { Dynamics365OauthService } from '../services/dynamics365Oauth.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { requestFromStartingBrowser } from '../../../test-support/oauthBinding.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

// ── ESM mock: assertPublicUrlAsync (the SSRF guard the controller runs before
// building the authorize URL). Default resolves (public host); per-test we make
// it reject to simulate a blocked loopback/private/metadata target.
const assertPublicUrlAsync = jest.fn().mockResolvedValue(undefined);
// Spread the real module first: every module pulled into this graph (svc's own
// code plus runner's engine/ssrf.js, shared/hmacSigner.js, components/shared/net)
// links against this mock, so ANY named export it omits is a hard link error at
// suite load, not a test failure. Enumerating the exports by hand made the suite
// break every time runner picked up a new shared-dto/network import. Only the
// symbols a test actually steers are overridden below.
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  ...jestEsm.requireActual<typeof import('@kineticflux/shared-dto/network')>('@kineticflux/shared-dto/network'),
  assertPublicUrlAsync,
  assertPublicUrlSync: jest.fn(),
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
  signWebhookBody: jest.fn().mockReturnValue('sha256=mock'),
  verifyWebhookSignature: jest.fn().mockReturnValue(true),
  parseWebhookTimestamp: jest.fn().mockReturnValue(Date.now()),
}));

const { Dynamics365OauthController } = await import('./dynamics365Oauth.controller.js');
const { Dynamics365StartDTO } = await import('./dynamics365OauthController.start.dto.js');

interface ResMock {
  req: Request;
  clearCookie: jest.Mock;
  status: jest.Mock;
  type: jest.Mock;
  send: jest.Mock<unknown, [string]>;
  locals: { cspNonce: string };
}
interface SvcMock {
  isConfigured: jest.Mock;
  buildAuthorizeUrl: jest.Mock;
  completeCallback: jest.Mock;
}

function mockRes(): ResMock {
  return {
    // svc-038-01: these cases finish in the browser that started the flow.
    req: requestFromStartingBrowser('the-state', 's', 'state'),
    clearCookie: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    send: (jest.fn() as jest.Mock<unknown, [string]>).mockReturnThis(),
    // SVC-XUX-001: oauthCallbackCspMiddleware mints this per-request; getCspNonce reads it off res.locals.
    locals: { cspNonce: 'test-csp-nonce' },
  };
}

const asRes = (res: ResMock): Response => res as unknown as Response;

function build() {
  const svc: SvcMock = {
    isConfigured: jest.fn().mockReturnValue(true),
    buildAuthorizeUrl: jest.fn().mockReturnValue('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x&state=abc.sig'),
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-d365' }),
  };
  const ctrl = new Dynamics365OauthController(svc as unknown as Dynamics365OauthService);
  return { ctrl, svc };
}

describe('Dynamics365OauthController', () => {
  beforeEach(() => {
    delete process.env.WEB_ORIGIN;
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
  });

  describe('status', () => {
    it('returns { configured } from the service', () => {
      const { ctrl, svc } = build();
      expect(ctrl.status(ORG)).toEqual({ configured: true });
      svc.isConfigured.mockReturnValue(false);
      expect(ctrl.status(ORG)).toEqual({ configured: false });
    });
  });

  describe('start — SSRF guard (W1)', () => {
    it('runs the SSRF guard BEFORE delegating, then delegates with the dataverseUrl', async () => {
      const { ctrl, svc } = build();
      const body = Object.assign(new Dynamics365StartDTO(), { dataverseUrl: 'https://yourorg.crm.dynamics.com' });
      const result = await ctrl.start(ORG, { sub: USER } as unknown as RequestUser, body);
      expect(assertPublicUrlAsync).toHaveBeenCalledWith('https://yourorg.crm.dynamics.com', 'dataverseUrl');
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER, 'https://yourorg.crm.dynamics.com', undefined);
      expect(result.authorizeUrl).toContain('login.microsoftonline.com');
    });

    it('rejects a host that the SSRF guard blocks (e.g. resolves to a private IP) WITHOUT delegating', async () => {
      const { ctrl, svc } = build();
      assertPublicUrlAsync.mockRejectedValue(new Error('dataverseUrl: host not allowed'));
      const body = Object.assign(new Dynamics365StartDTO(), { dataverseUrl: 'https://internal.dynamics.com' });
      await expect(ctrl.start(ORG, { sub: USER } as unknown as RequestUser, body)).rejects.toMatchObject({
        response: { code: 'DYNAMICS365_DATAVERSE_URL_BLOCKED' },
      });
      expect(svc.buildAuthorizeUrl).not.toHaveBeenCalled();
    });

    it.each([
      ['DNS that does not answer can be tried again', 'EAI_AGAIN', { status: 503, response: { code: 'CONNECTOR_DNS_UNAVAILABLE' } }],
      ['a host that does not exist is refused', 'ENOTFOUND', { status: 400, response: { code: 'DYNAMICS365_DATAVERSE_URL_BLOCKED' } }],
    ])('%s (svc-1015-02)', async (_name, code, expected) => {
      const { ctrl, svc } = build();
      assertPublicUrlAsync.mockRejectedValue(new Error('dataverseUrl: host not allowed', { cause: { code } }));
      const body = Object.assign(new Dynamics365StartDTO(), { dataverseUrl: 'https://yourorg.crm.dynamics.com' });
      await expect(ctrl.start(ORG, { sub: USER } as unknown as RequestUser, body)).rejects.toMatchObject(expected);
      expect(svc.buildAuthorizeUrl).not.toHaveBeenCalled();
    });

    it('the SSRF rejection is a BadRequestException (400), not a 500', async () => {
      const { ctrl } = build();
      assertPublicUrlAsync.mockRejectedValue(new Error('blocked'));
      const body = Object.assign(new Dynamics365StartDTO(), { dataverseUrl: 'https://internal.dynamics.com' });
      await expect(ctrl.start(ORG, { sub: USER } as unknown as RequestUser, body)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('propagates ServiceUnavailableException from the service when not configured', async () => {
      const { ctrl, svc } = build();
      svc.buildAuthorizeUrl.mockImplementation(() => {
        throw new ServiceUnavailableException('not configured');
      });
      const body = Object.assign(new Dynamics365StartDTO(), { dataverseUrl: 'https://yourorg.crm.dynamics.com' });
      await expect(ctrl.start(ORG, { sub: USER } as unknown as RequestUser, body)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('declares a 5/min/IP throttle', () => {
      const proto = Object.getPrototypeOf(new Dynamics365OauthController({} as unknown as Dynamics365OauthService)) as Record<string, unknown>;
      const startHandler = proto.start;
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', startHandler as object) as number;
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', startHandler as object) as number;
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('Dynamics365StartDTO validation', () => {
    async function validate_(dataverseUrl: unknown) {
      const dto = Object.assign(new Dynamics365StartDTO(), { dataverseUrl });
      return validate(dto);
    }

    it('passes for a valid https dynamics URL', async () => {
      expect(await validate_('https://yourorg.crm.dynamics.com')).toHaveLength(0);
    });

    it('rejects a non-https URL', async () => {
      expect((await validate_('http://yourorg.crm.dynamics.com')).length).toBeGreaterThan(0);
    });

    it('rejects a non-URL string', async () => {
      expect((await validate_('not a url')).length).toBeGreaterThan(0);
    });

    it('rejects a missing dataverseUrl', async () => {
      expect((await validate_(undefined)).length).toBeGreaterThan(0);
    });
  });

  describe('callback', () => {
    it('responds 400 + close-html when state missing', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('code', undefined, asRes(res));
      expect(res.status).toHaveBeenCalledWith(400);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"ok":false');
      expect(sent).toContain('Missing code or state');
    });

    it('responds 200 + success postMessage on happy path', async () => {
      const { ctrl, svc } = build();
      const res = mockRes();
      await ctrl.callback('the-code', 'the-state', asRes(res));
      expect(svc.completeCallback).toHaveBeenCalledWith('the-code', 'the-state');
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"type":"dynamics365-oauth"');
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-d365"');
    });

    it('hides a non-HttpException message behind "OAuth failed."', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new Error('internal dataverse detail'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).not.toContain('internal dataverse detail');
      expect(sent).toContain('OAuth failed.');
    });

    it('uses the validated WEB_ORIGIN as the postMessage target, never "*"', async () => {
      process.env.WEB_ORIGIN = 'https://web.example';
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"https://web.example"');
      expect(sent).not.toMatch(/postMessage\([^)]*,\s*"\*"\)/);
    });
  });
});
