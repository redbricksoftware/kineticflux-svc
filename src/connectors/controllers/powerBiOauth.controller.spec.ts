import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PowerBiOauthController } from './powerBiOauth.controller.js';
import { PowerBiOauthService } from '../services/powerBiOauth.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { requestFromStartingBrowser } from '../../../test-support/oauthBinding.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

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
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-pbi' }),
  };
  const ctrl = new PowerBiOauthController(svc as unknown as PowerBiOauthService);
  return { ctrl, svc };
}

describe('PowerBiOauthController', () => {
  beforeEach(() => {
    delete process.env.WEB_ORIGIN;
  });

  describe('status', () => {
    it('returns { configured } from the service', () => {
      const { ctrl, svc } = build();
      expect(ctrl.status(ORG)).toEqual({ configured: true });
      svc.isConfigured.mockReturnValue(false);
      expect(ctrl.status(ORG)).toEqual({ configured: false });
    });
  });

  describe('start', () => {
    it('delegates to powerBiOauth.buildAuthorizeUrl with orgId + user.sub', async () => {
      const { ctrl, svc } = build();
      const result = await ctrl.start(ORG, { sub: USER } as unknown as RequestUser);
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER, undefined);
      expect(result.authorizeUrl).toContain('login.microsoftonline.com');
    });

    it('propagates ServiceUnavailableException when not configured', async () => {
      const { ctrl, svc } = build();
      svc.buildAuthorizeUrl.mockImplementation(() => {
        throw new ServiceUnavailableException('not configured');
      });
      await expect(ctrl.start(ORG, { sub: USER } as unknown as RequestUser)).rejects.toThrow(ServiceUnavailableException);
    });

    it('declares a 5/min/IP throttle so OAuth-start cannot be flooded', () => {
      const proto = Object.getPrototypeOf(new PowerBiOauthController({} as unknown as PowerBiOauthService)) as Record<string, unknown>;
      const startHandler = proto.start;
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', startHandler as object) as number;
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', startHandler as object) as number;
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('callback', () => {
    it('responds 400 + close-html when code missing', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback(undefined, 'state', asRes(res));
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.type).toHaveBeenCalledWith('text/html');
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('window.opener');
      expect(sent).toContain('"ok":false');
      expect(sent).toContain('Missing code or state');
    });

    it('responds 200 + success postMessage on happy path', async () => {
      const { ctrl, svc } = build();
      const res = mockRes();
      await ctrl.callback('the-code', 'the-state', asRes(res));
      expect(svc.completeCallback).toHaveBeenCalledWith('the-code', 'the-state');
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"type":"power-bi-oauth"');
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-pbi"');
    });

    it('hides a non-HttpException message behind the generic "OAuth failed."', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new Error('internal power-bi detail'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"ok":false');
      expect(sent).not.toContain('internal power-bi detail');
      expect(sent).toContain('OAuth failed.');
    });

    it('surfaces an HttpException message (our curated error)', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new BadRequestException({ code: 'POWERBI_OAUTH_EXCHANGE_FAILED', message: 'Power BI rejected the OAuth code.' }));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('Power BI rejected the OAuth code.');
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

    it('falls back to http://localhost:5173 when WEB_ORIGIN unset (never "*")', async () => {
      delete process.env.WEB_ORIGIN;
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"http://localhost:5173"');
      expect(sent).not.toMatch(/postMessage\([^)]*,\s*"\*"\)/);
    });
  });
});
