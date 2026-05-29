import { Module } from '@nestjs/common';
import { LogMailerService } from './logMailer.service.js';
import { MailService } from './mail.service.js';

@Module({
  providers: [
    {
      provide: MailService,
      useFactory: (): MailService => {
        const provider = (process.env.MAILER_PROVIDER ?? 'log').toLowerCase().trim();
        switch (provider) {
          case 'log':
            return new LogMailerService();
          // Future: case 'smtp': return new SmtpMailerService(...);
          // Future: case 'ses': return new SesMailerService(...);
          default:
            throw new Error(`MAILER_PROVIDER='${provider}' is not implemented. Supported: 'log'.`);
        }
      },
    },
  ],
  exports: [MailService],
})
export class MailModule {}
