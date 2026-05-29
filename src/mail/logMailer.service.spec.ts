import { Logger } from '@nestjs/common';
import { LogMailerService } from './logMailer.service.js';

describe('LogMailerService', () => {
  let svc: LogMailerService;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    svc = new LogMailerService();
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('logs to and subject but NEVER body', async () => {
    await svc.send({
      to: 'alice@example.com',
      subject: 'Reset your password',
      body: 'Click: https://app/reset?token=secret-token-here',
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = logSpy.mock.calls[0][0] as string;
    expect(logged).toContain('alice@example.com');
    expect(logged).toContain('Reset your password');
    expect(logged).not.toContain('secret-token-here');
    expect(logged).not.toContain('body=');
  });
});
