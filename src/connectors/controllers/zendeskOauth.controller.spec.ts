import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import type { Request, Response } from 'express';
import { ZendeskOauthController } from './zendeskOauth.controller.js';
import { ZendeskOauthService } from '../services/zendeskOauth.service.js';
import { ZendeskOauthStartDTO } from './zendeskOauthController.start.dto.js';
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
    buildAuthorizeUrl: jest.fn().mockReturnValue('https://acmedev.zendesk.com/oauth/authorizations/new?client_id=x&state=abc.sig'),
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-ci', subdomain: 'acmedev' }),
  };
  const ctrl = new ZendeskOauthController(svc as unknown as ZendeskOauthService);
  return { ctrl, svc };
}

describe('ZendeskOauthController', () => {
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
    it('delegates to zendeskOauth.buildAuthorizeUrl with orgId, user.sub, and subdomain', async () => {
      const { ctrl, svc } = build();
      const dto = Object.assign(new ZendeskOauthStartDTO(), { subdomain: 'acmedev' });
      const result = await ctrl.start(ORG, dto, { sub: USER } as unknown as RequestUser);
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER, 'acmedev', undefined);
      expect(result.authorizeUrl).toContain('zendesk.com/oauth/authorizations/new');
    });

    it('propagates ServiceUnavailableException from requireConfigured when not configured', async () => {
      const { ctrl, svc } = build();
      svc.buildAuthorizeUrl.mockImplementation(() => {
        throw new ServiceUnavailableException('not configured');
      });
      const dto = Object.assign(new ZendeskOauthStartDTO(), { subdomain: 'acmedev' });
      await expect(ctrl.start(ORG, dto, { sub: USER } as unknown as RequestUser)).rejects.toThrow(ServiceUnavailableException);
    });

    it('declares a 5/min/IP throttle so OAuth-start cannot be flooded', () => {
      const proto = Object.getPrototypeOf(new ZendeskOauthController({} as unknown as ZendeskOauthService)) as Record<string, unknown>;
      const startHandler = proto.start;
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', startHandler as object) as number;
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', startHandler as object) as number;
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
    });
  });

  describe('ZendeskOauthStartDTO validation', () => {
    async function validate_(subdomain: string) {
      const dto = Object.assign(new ZendeskOauthStartDTO(), { subdomain });
      return validate(dto);
    }

    it('passes for a valid subdomain', async () => {
      expect(await validate_('acmedev')).toHaveLength(0);
    });

    it('passes for subdomain with hyphens', async () => {
      expect(await validate_('acme-dev-123')).toHaveLength(0);
    });

    it('fails for subdomain with a dot', async () => {
      const errors = await validate_('acme.dev');
      expect(errors.length).toBeGreaterThan(0);
    });

    it('fails for subdomain with uppercase', async () => {
      const errors = await validate_('AcmeDev');
      expect(errors.length).toBeGreaterThan(0);
    });

    it('fails for subdomain with leading hyphen', async () => {
      const errors = await validate_('-acmedev');
      expect(errors.length).toBeGreaterThan(0);
    });

    it('fails for empty subdomain', async () => {
      const errors = await validate_('');
      expect(errors.length).toBeGreaterThan(0);
    });

    it('fails for subdomain exceeding 63 chars', async () => {
      const errors = await validate_('a'.repeat(64));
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

    it('responds 400 + close-html when state missing', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('code', undefined, asRes(res));
      expect(res.status).toHaveBeenCalledWith(400);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"ok":false');
    });

    it('responds 200 + success postMessage payload on happy path', async () => {
      const { ctrl, svc } = build();
      const res = mockRes();
      await ctrl.callback('the-code', 'the-state', asRes(res));
      expect(svc.completeCallback).toHaveBeenCalledWith('the-code', 'the-state');
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"type":"zendesk-oauth"');
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-ci"');
      expect(sent).toContain('"subdomain":"acmedev"');
    });

    it('responds 200 + GENERIC failure message when service throws a non-HttpException (no internal-message leak)', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new Error('OAuth blew up'));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"type":"zendesk-oauth"');
      expect(sent).toContain('"ok":false');
      // sanitizeOauthError hides a raw Error message — only "OAuth failed." surfaces.
      expect(sent).not.toContain('OAuth blew up');
      expect(sent).toContain('OAuth failed.');
    });

    it('responds 200 + surfaces an HttpException message (our own curated error)', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockRejectedValue(new BadRequestException({ code: 'ZENDESK_OAUTH_EXCHANGE_FAILED', message: 'Zendesk rejected the OAuth code.' }));
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"ok":false');
      expect(sent).toContain('Zendesk rejected the OAuth code.');
    });

    it('uses WEB_ORIGIN as the postMessage target when set (not "*")', async () => {
      process.env.WEB_ORIGIN = 'https://web.example';
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"https://web.example"');
      expect(sent).not.toMatch(/postMessage\([^)]*, *"\*"\)/);
    });

    it('falls back to http://localhost:5173 when WEB_ORIGIN is unset (never "*")', async () => {
      delete process.env.WEB_ORIGIN;
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).toContain('"http://localhost:5173"');
      expect(sent).not.toMatch(/postMessage\([^)]*, *"\*"\)/);
    });

    it('escapes < / > in the payload to neutralize </script> injection via subdomain or message', async () => {
      const { ctrl, svc } = build();
      svc.completeCallback.mockResolvedValue({ connectorInstanceId: 'ci', subdomain: '</script><img>' });
      const res = mockRes();
      await ctrl.callback('c', 's', asRes(res));
      const sent = res.send.mock.calls[0][0];
      expect(sent).not.toContain('</script><img>');
      expect(sent).toContain('\\u003C/script\\u003E\\u003Cimg\\u003E');
    });
  });
});
