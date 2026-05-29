import { validate } from 'class-validator';
import type { Response } from 'express';
import { ZendeskOauthController } from './zendeskOauth.controller.js';
import { ZendeskOauthService } from '../services/zendeskOauth.service.js';
import { ZendeskOauthStartDTO } from './zendeskOauthController.start.dto.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function mockRes() {
  const res: Partial<Response> = {
    status: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };
  return res as Response;
}

function build() {
  const svc = {
    isConfigured: jest.fn().mockReturnValue(true),
    buildAuthorizeUrl: jest.fn().mockReturnValue('https://acmedev.zendesk.com/oauth/authorizations/new?client_id=x&state=abc.sig'),
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-ci', subdomain: 'acmedev' }),
  } as unknown as ZendeskOauthService;
  const ctrl = new ZendeskOauthController(svc);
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
      (svc.isConfigured as jest.Mock).mockReturnValue(false);
      expect(ctrl.status(ORG)).toEqual({ configured: false });
    });
  });

  describe('start', () => {
    it('delegates to zendeskOauth.buildAuthorizeUrl with orgId, user.sub, and subdomain', () => {
      const { ctrl, svc } = build();
      const dto = Object.assign(new ZendeskOauthStartDTO(), { subdomain: 'acmedev' });
      const result = ctrl.start(ORG, dto, { sub: USER } as never);
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER, 'acmedev');
      expect(result.authorizeUrl).toContain('zendesk.com/oauth/authorizations/new');
    });

    it('propagates ServiceUnavailableException from requireConfigured when not configured', () => {
      const { ctrl, svc } = build();
      const { ServiceUnavailableException } = jest.requireActual('@nestjs/common') as typeof import('@nestjs/common');
      (svc.buildAuthorizeUrl as jest.Mock).mockImplementation(() => {
        throw new ServiceUnavailableException('not configured');
      });
      const dto = Object.assign(new ZendeskOauthStartDTO(), { subdomain: 'acmedev' });
      expect(() => ctrl.start(ORG, dto, { sub: USER } as never)).toThrow(ServiceUnavailableException);
    });

    it('declares a 5/min/IP throttle so OAuth-start cannot be flooded', () => {
      const proto = Object.getPrototypeOf(new ZendeskOauthController({} as never));
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', proto.start);
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', proto.start);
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
      await ctrl.callback(undefined, 'state', res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.type).toHaveBeenCalledWith('text/html');
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('window.opener');
      expect(sent).toContain('"ok":false');
      expect(sent).toContain('Missing code or state');
    });

    it('responds 400 + close-html when state missing', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('code', undefined, res);
      expect(res.status).toHaveBeenCalledWith(400);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('"ok":false');
    });

    it('responds 200 + success postMessage payload on happy path', async () => {
      const { ctrl, svc } = build();
      const res = mockRes();
      await ctrl.callback('the-code', 'the-state', res);
      expect(svc.completeCallback).toHaveBeenCalledWith('the-code', 'the-state');
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('"type":"zendesk-oauth"');
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-ci"');
      expect(sent).toContain('"subdomain":"acmedev"');
    });

    it('responds 200 + failure postMessage when service throws', async () => {
      const { ctrl, svc } = build();
      (svc.completeCallback as jest.Mock).mockRejectedValue(new Error('OAuth blew up'));
      const res = mockRes();
      await ctrl.callback('c', 's', res);
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('"type":"zendesk-oauth"');
      expect(sent).toContain('"ok":false');
      expect(sent).toContain('OAuth blew up');
    });

    it('uses WEB_ORIGIN as the postMessage target when set (not "*")', async () => {
      process.env.WEB_ORIGIN = 'https://web.example';
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', res);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('"https://web.example"');
      expect(sent).not.toMatch(/postMessage\([^)]*, *"\*"\)/);
    });

    it('falls back to http://localhost:5173 when WEB_ORIGIN is unset (never "*")', async () => {
      delete process.env.WEB_ORIGIN;
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('c', 's', res);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('"http://localhost:5173"');
      expect(sent).not.toMatch(/postMessage\([^)]*, *"\*"\)/);
    });

    it('escapes `</` sequences in the payload to neutralize </script> injection via subdomain or message', async () => {
      const { ctrl, svc } = build();
      (svc.completeCallback as jest.Mock).mockResolvedValue({ connectorInstanceId: 'ci', subdomain: '</script><img>' });
      const res = mockRes();
      await ctrl.callback('c', 's', res);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).not.toMatch(/<\/script><img>/);
      expect(sent).toContain('<\\/script>');
    });
  });
});
