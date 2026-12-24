/**
 * svc-12-F1: MicrosoftOauthController delegates to BaseOauthController.renderOauthCallback
 *
 * Regression suite verifying that the m365 callback route:
 *   - routes through the audited buildOauthCloseHtml (escapeJsonForScript — U+2028/U+2029 neutralised)
 *   - hides non-HttpException internal error messages behind 'OAuth failed.' (sanitizeOauthError)
 *   - does NOT inject raw err.message into the postMessage payload
 *   - honours WEB_ORIGIN as the postMessage target, never '*'
 */
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { MicrosoftOauthService } from '../services/microsoftOauth.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { requestFromStartingBrowser } from '../../../test-support/oauthBinding.js';

const { MicrosoftOauthController } = await import('./microsoft-oauth.controller.js');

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
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-m365-instance' }),
  };
  const ctrl = new MicrosoftOauthController(svc as unknown as MicrosoftOauthService);
  return { ctrl, svc };
}

describe('MicrosoftOauthController (svc-12-F1)', () => {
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
    it('delegates to service.buildAuthorizeUrl', async () => {
      const { ctrl, svc } = build();
      const result = await ctrl.start(ORG, { sub: USER } as unknown as RequestUser);
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER, undefined);
      expect(result.authorizeUrl).toContain('login.microsoftonline.com');
    });

    it('declares a 5/min/IP throttle', () => {
      const proto = Object.getPrototypeOf(new MicrosoftOauthController({} as unknown as MicrosoftOauthService)) as Record<string, unknown>;
      const startHandler = proto.start;
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', startHandler as object) as number;
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', startHandler as object) as number;
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('callback — svc-12-F1 hardening', () => {
    it('responds 400 + close-html when state missing', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('code', undefined, asRes(res));
      expect(res.status).toHaveBeenCalledWith(400);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"ok":false');
      expect(sent).toContain('Missing code or state');
    });

    it('responds 400 + close-html when code missing', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback(undefined, 'state', asRes(res));
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('responds 200 + success postMessage on happy path', async () => {
      const { ctrl, svc } = build();
      const res = mockRes();
      await ctrl.callback('the-code', 'the-state', asRes(res));
      expect(svc.completeCallback).toHaveBeenCalledWith('the-code', 'the-state');
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"type":"m365-oauth"');
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-m365-instance"');
    });

    // svc-12-F1 core: non-HttpException internal messages MUST NOT reach the browser
    it('hides a non-HttpException message (TypeError, driver error, etc.) behind "OAuth failed."', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new TypeError('fetch failed: ECONNREFUSED internal-db:5432'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).not.toContain('ECONNREFUSED');
      expect(sent).not.toContain('internal-db');
      expect(sent).toContain('OAuth failed.');
    });

    it('hides a raw Error message with internal detail behind "OAuth failed."', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new Error('Redis connection refused on 127.0.0.1:6379'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).not.toContain('Redis connection refused');
      expect(sent).toContain('OAuth failed.');
    });

    // svc-12-F1 core: HttpException messages from our own code DO surface
    it('surfaces an HttpException message (our controlled error) in the failure page', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new BadRequestException('invalid state signature'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('invalid state signature');
    });

    it('surfaces a ServiceUnavailableException message in the failure page', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new ServiceUnavailableException('Microsoft OAuth not configured'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('Microsoft OAuth not configured');
    });

    // svc-12-F1 core: escapeJsonForScript neutralises U+2028/U+2029 in the payload
    it('neutralises U+2028 (LS) and U+2029 (PS) in the postMessage payload', async () => {
      const { ctrl, svc } = build();
      // If the error message contains U+2028/U+2029 they must be escaped.
      // Since non-HttpException messages are hidden, test via a controlled HttpException.
      const dangerous = `bad\u2028value\u2029here`;
      svc.completeCallback.mockRejectedValue(new BadRequestException(dangerous));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      // The raw codepoints must not appear verbatim in the HTML.
      expect(sent).not.toContain('\u2028');
      expect(sent).not.toContain('\u2029');
    });

    // svc-12-F1 core: escapeJsonForScript escapes bare `<` and `>` in values
    // (not just `</` — the prior local buildCloseHtml only escaped `</`).
    it('escapes bare `<` and `>` via \\u003C / \\u003E — raw angle brackets do not appear verbatim', async () => {
      const { ctrl, svc } = build();
      // An HttpException whose message contains an XSS attempt.
      svc.completeCallback.mockRejectedValue(new BadRequestException('<img src=x onerror=alert(1)>'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      // Raw `<img` must NOT appear verbatim — it should be <img.
      expect(sent).not.toContain('<img');
      // The `>` after alert(1) must also be escaped.
      expect(sent).not.toContain('alert(1)>');
      // The unicode escapes SHOULD be present.
      expect(sent).toContain('\\u003C');
      expect(sent).toContain('\\u003E');
    });

    it('uses WEB_ORIGIN as the postMessage target, never "*"', async () => {
      process.env.WEB_ORIGIN = 'https://app.example.com';
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"https://app.example.com"');
      expect(sent).not.toMatch(/postMessage\([^)]*,\s*"\*"\)/);
    });
  });
});
