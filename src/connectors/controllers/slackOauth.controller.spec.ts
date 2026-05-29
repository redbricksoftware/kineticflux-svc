import type { Response } from 'express';
import { SlackOauthController } from './slackOauth.controller.js';
import { SlackOauthService } from '../services/slackOauth.service.js';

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
    buildAuthorizeUrl: jest.fn().mockReturnValue('https://slack.com/oauth/v2/authorize?client_id=x&state=abc.sig'),
    completeCallback: jest.fn().mockResolvedValue({ connectorInstanceId: 'new-ci', workspaceName: 'Acme' }),
  } as unknown as SlackOauthService;
  const ctrl = new SlackOauthController(svc);
  return { ctrl, svc };
}

describe('SlackOauthController', () => {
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
    it('delegates to slackOauth.buildAuthorizeUrl with orgId + actor id', () => {
      const { ctrl, svc } = build();
      const result = ctrl.start(ORG, { sub: USER } as never);
      expect(svc.buildAuthorizeUrl).toHaveBeenCalledWith(ORG, USER);
      expect(result.authorizeUrl).toContain('slack.com/oauth/v2/authorize');
    });

    it('declares a 5/min/IP throttle so OAuth-start cannot be flooded', () => {
      const proto = Object.getPrototypeOf(new SlackOauthController({} as never));
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', proto.start);
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', proto.start);
      expect(limit).toBe(5);
      expect(ttl).toBe(60_000);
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

    it('responds 200 + success postMessage payload on happy path', async () => {
      const { ctrl, svc } = build();
      const res = mockRes();
      await ctrl.callback('the-code', 'the-state', res);
      expect(svc.completeCallback).toHaveBeenCalledWith('the-code', 'the-state');
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      expect(sent).toContain('"ok":true');
      expect(sent).toContain('"instanceId":"new-ci"');
      expect(sent).toContain('"workspaceName":"Acme"');
    });

    it('responds 200 + failure postMessage when service throws', async () => {
      const { ctrl, svc } = build();
      (svc.completeCallback as jest.Mock).mockRejectedValue(new Error('OAuth blew up'));
      const res = mockRes();
      await ctrl.callback('c', 's', res);
      expect(res.status).toHaveBeenCalledWith(200);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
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

    it('escapes `</` sequences in the payload to neutralize </script> injection via workspaceName', async () => {
      const { ctrl, svc } = build();
      (svc.completeCallback as jest.Mock).mockResolvedValue({ connectorInstanceId: 'ci', workspaceName: '</script><img>' });
      const res = mockRes();
      await ctrl.callback('c', 's', res);
      const sent = (res.send as jest.Mock).mock.calls[0][0] as string;
      // The raw `</script>` substring should not appear in the rendered HTML
      // — the replacer rewrites the `</` so the inline <script> can't be
      // broken out of via injected data.
      expect(sent).not.toMatch(/<\/script><img>/);
      expect(sent).toContain('<\\/script>');
    });
  });
});
