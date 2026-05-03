import { Injectable, Logger } from '@nestjs/common';
import { MailService, SendMailParams } from './mail.service';

@Injectable()
export class LogMailerService extends MailService {
  private readonly logger = new Logger(LogMailerService.name);

  async send(params: SendMailParams): Promise<void> {
    this.logger.log(
      `MAIL → to=${params.to} subject="${params.subject}" body=${params.body}`,
    );
  }
}
