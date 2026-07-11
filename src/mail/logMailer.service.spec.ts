import { Logger } from '@nestjs/common';
import { LogMailerService } from './logMailer.service.js';
import { EmailTemplateService } from './emailTemplate.service.js';

describe('LogMailerService', () => {
  let svc: LogMailerService;
  let logSpy: jest.Mock<void, [unknown, ...unknown[]]>;

  beforeEach(() => {
    svc = new LogMailerService(new EmailTemplateService());
    logSpy = jest.fn<void, [unknown, ...unknown[]]>();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(logSpy);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('send', () => {
    it('logs to and subject but NEVER body', async () => {
      await svc.send({
        to: 'alice@example.com',
        subject: 'Reset your password',
        body: 'Click: https://app/reset?token=secret-token-here',
      });
      expect(logSpy).toHaveBeenCalledTimes(1);
      const logged = logSpy.mock.calls[0][0];
      expect(typeof logged).toBe('string');
      expect(logged).toContain('alice@example.com');
      expect(logged).toContain('Reset your password');
      expect(logged).not.toContain('secret-token-here');
      expect(logged).not.toContain('body=');
    });
  });

  describe('sendTemplate', () => {
    it('renders the template (validating it against the real pipeline) but logs only identifying metadata, never the rendered html/context', async () => {
      await svc.sendTemplate('alice@example.com', 'Credit alert', 'credit-threshold', {
        orgName: 'Acme Corp',
        periodKey: '2026-07',
        percent: 80,
        spentCredits: '80',
        allotmentCredits: '100',
      });
      expect(logSpy).toHaveBeenCalledTimes(1);
      const logged = logSpy.mock.calls[0][0];
      expect(typeof logged).toBe('string');
      expect(logged).toContain('alice@example.com');
      expect(logged).toContain('Credit alert');
      expect(logged).toContain('credit-threshold');
      expect(logged).not.toContain('Acme Corp');
      expect(logged).not.toContain('<mjml');
      expect(logged).not.toContain('<html');
    });

    it('logs a non-zero rendered byte count, proving the template actually rendered', async () => {
      await svc.sendTemplate('alice@example.com', 'Credit alert', 'credit-threshold', { orgName: 'Acme', periodKey: '2026-07' });
      const logged = logSpy.mock.calls[0][0] as string;
      const match = /renderedHtmlBytes=(\d+)/.exec(logged);
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBeGreaterThan(0);
    });
  });
});
