import { Module } from '@nestjs/common';
import { LogMailerService } from './logMailer.service.js';
import { MailService } from './mail.service.js';
import { EmailTemplateService } from './emailTemplate.service.js';
import { SesMailerService } from './sesMailer.service.js';
import { SmtpMailerService } from './smtpMailer.service.js';

@Module({
  providers: [
    EmailTemplateService,
    {
      provide: MailService,
      useFactory: (templateService: EmailTemplateService): MailService => {
        const provider = (process.env.MAILER_PROVIDER ?? 'log').toLowerCase().trim();
        switch (provider) {
          case 'log':
            return new LogMailerService(templateService);
          case 'ses':
            return new SesMailerService(templateService);
          case 'smtp':
            return new SmtpMailerService(templateService);
          default:
            throw new Error(`MAILER_PROVIDER='${provider}' is not implemented. Supported: 'log', 'ses', 'smtp'.`);
        }
      },
      inject: [EmailTemplateService],
    },
  ],
  exports: [MailService, EmailTemplateService],
})
export class MailModule {}
