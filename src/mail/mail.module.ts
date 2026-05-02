import { Module } from '@nestjs/common';
import { LogMailerService } from './logMailer.service';
import { MailService } from './mail.service';

@Module({
  providers: [{ provide: MailService, useClass: LogMailerService }],
  exports: [MailService],
})
export class MailModule {}
