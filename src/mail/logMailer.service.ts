import { Injectable, Logger } from '@nestjs/common';
import { MailService, SendMailParams } from './mail.service.js';
import { EmailTemplateService } from './emailTemplate.service.js';

@Injectable()
export class LogMailerService extends MailService {
  readonly delivers = false;
  private readonly logger = new Logger(LogMailerService.name);

  constructor(private readonly templateService: EmailTemplateService) {
    super();
  }

  send(params: SendMailParams): Promise<void> {
    // Intentionally omit `body` — it commonly contains password-reset tokens
    // and other single-use secrets that must never enter application logs.
    this.logger.log(`MAIL (not sent, MAILER_PROVIDER=log) → to=${params.to} subject="${params.subject}" (body omitted)`);
    return Promise.resolve();
  }

  sendTemplate(to: string, subject: string, templateName: string, context: Record<string, unknown>): Promise<void> {
    // Actually render (not skip) so a broken template surfaces in dev/test
    // against the real pipeline, not only the first time SES is selected.
    // Log only identifying metadata — the rendered html/context may embed
    // org-identifying data, so it's omitted the same way send() omits body.
    const { html } = this.templateService.render(templateName, context);
    this.logger.log(`MAIL (template, not sent, MAILER_PROVIDER=log) → to=${to} subject="${subject}" template=${templateName} renderedHtmlBytes=${html.length}`);
    return Promise.resolve();
  }
}
