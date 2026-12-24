import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import type { Request, Response } from 'express';
import { RingcentralOauthController } from './ringcentralOauth.controller.js';
import { RingcentralOauthService } from '../services/ringcentralOauth.service.js';
import { RingcentralStartDto } from './ringcentralOauthController.start.dto.js';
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
    buildAuthorizeUrl: jest.fn().mockReturnValue('https://platform.ringcentral.com/restapi/oauth/authorize?client_id=x&state=abc.sig'),
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-rc' }),
  };
  const ctrl = new RingcentralOauthController(svc as unknown as RingcentralOauthService);
  return { ctrl, svc };
}

describe('RingcentralOauthController', () => {
  beforeEach(() => {
    delete process.env.WEB_ORIGIN;
  });

  describe('status', () => {
    it('returns { configured: true } when service says so', () => {
      const { ctrl } = build();
      expect(ctrl.status(ORG)).toEqual({ configured: true });
    });

    it('returns { configured: false } when service says so', () => {
      const { ctrl, svc } = build();
      svc.isConfigured.mockReturnValue(false);
      expect(ctrl.status(ORG)).toEqual({ configured: false });
    });
  });

  describe('start', () => {
    it('delegates to ringcentralOauth.buildAuthorizeUrl with orgId, user.sub, environment', async () => {
      const { ctrl, svc } = build();
      const dto = Object.assign(new RingcentralStartDto(), { environment: 'production' as const });
      const result = await ctrl.start(ORG, dto, { sub: USER } as unknown as RequestUser);
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER, 'production', undefined);
      expect(result.authorizeUrl).toContain('platform.ringcentral.com');
    });

    it('propagates ServiceUnavailableException when not configured', async () => {
      const { ctrl, svc } = build();
      svc.buildAuthorizeUrl.mockImplementation(() => {
        throw new ServiceUnavailableException('not configured');
      });
      const dto = Object.assign(new RingcentralStartDto(), { environment: 'sandbox' as const });
      await expect(ctrl.start(ORG, dto, { sub: USER } as unknown as RequestUser)).rejects.toThrow(ServiceUnavailableException);
    });

    it('declares a 5/min/IP throttle so OAuth-start cannot be flooded', () => {
      const proto = Object.getPrototypeOf(new RingcentralOauthController({} as unknown as RingcentralOauthService)) as Record<string, unknown>;
      const startHandler = proto.start;
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', startHandler as object) as number;
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', startHandler as object) as number;
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('RingcentralStartDto validation', () => {
    async function validate_(environment: unknown) {
      const dto = Object.assign(new RingcentralStartDto(), { environment });
      return validate(dto);
    }

    it('passes for "sandbox"', async () => {
      expect(await validate_('sandbox')).toHaveLength(0);
    });

    it('passes for "production"', async () => {
      expect(await validate_('production')).toHaveLength(0);
    });

    it('rejects an unknown environment value', async () => {
      expect((await validate_('staging')).length).toBeGreaterThan(0);
    });

    it('rejects a missing environment', async () => {
      expect((await validate_(undefined)).length).toBeGreaterThan(0);
    });

    it('rejects a non-string environment', async () => {
      expect((await validate_(123)).length).toBeGreaterThan(0);
    });

    it('rejects an unknown extra field via forbidNonWhitelisted (no connectorInstanceId carried)', async () => {
      const dto = Object.assign(new RingcentralStartDto(), { environment: 'sandbox', connectorInstanceId: 'x' });
      const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
      expect(errors.length).toBeGreaterThan(0);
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
      expect(sent).toContain('"type":"ringcentral-oauth"');
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-rc"');
    });

    it('hides a non-HttpException message behind the generic "OAuth failed."', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new Error('internal RingCentral detail'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"ok":false');
      expect(sent).not.toContain('internal RingCentral detail');
      expect(sent).toContain('OAuth failed.');
    });

    it('surfaces an HttpException message (our curated error)', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new BadRequestException({ code: 'RINGCENTRAL_OAUTH_EXCHANGE_FAILED', message: 'RingCentral rejected the OAuth code.' }));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('RingCentral rejected the OAuth code.');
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
