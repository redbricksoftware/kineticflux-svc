import { Test } from '@nestjs/testing';
import { MailModule } from './mail.module.js';
import { MailService } from './mail.service.js';

describe('MailModule', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  const chosen = async (env: Record<string, string>): Promise<MailService> => {
    Object.assign(process.env, env);
    return (await Test.createTestingModule({ imports: [MailModule] }).compile()).get(MailService);
  };

  it.each([
    ['log', {}, 'LogMailerService', false],
    ['none', {}, 'NoMailerService', false],
    ['ses', { AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'a@example.com' }, 'SesMailerService', true],
    ['smtp', { SMTP_HOST: 'localhost', MAIL_FROM_ADDRESS: 'a@example.com' }, 'SmtpMailerService', true],
  ])('%s: says whether its mails reach anybody', async (provider, env, name, delivers) => {
    const mailer = await chosen({ MAILER_PROVIDER: provider, ...env });
    expect(mailer.constructor.name).toBe(name);
    expect(mailer.delivers).toBe(delivers);
    expect(mailer.handsOutLinks === true).toBe(provider === 'none');
  });

  it('refuses a provider that it does not know, and names those that it does', async () => {
    await expect(chosen({ MAILER_PROVIDER: 'pigeon' })).rejects.toThrow(/'log', 'none', 'ses', 'smtp'/);
  });
});
