import { Injectable, Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { EmailTemplateService } from './emailTemplate.service.js';
import { MailService, SendMailParams } from './mail.service.js';
import { stripCrLf } from './safe-mail-text.helper.js';
import { readSmtpConfig } from './smtpConfig.js';

/** For each step of the connection, and for how long the server may say nothing. */
const SMTP_TIMEOUT_MS = 15_000;

/**
 * MailService over SMTP, for any mail provider or a server of one's own. For the settings
 * see smtpConfig.ts.
 *
 * A mail that failed is not tried again here: the server may have taken it before the
 * connection broke, and then it would arrive twice. The caller reports it.
 */
@Injectable()
export class SmtpMailerService extends MailService {
  readonly delivers = true;
  private readonly logger = new Logger(SmtpMailerService.name);
  private readonly transport: Transporter;

  /** `ca` is for tests. For a certificate of your own, start svc with NODE_EXTRA_CA_CERTS. */
  constructor(
    private readonly templateService: EmailTemplateService,
    ca?: string,
    timeoutMs = SMTP_TIMEOUT_MS,
  ) {
    super();
    const { host, port, tls, auth, from } = readSmtpConfig();
    this.transport = createTransport(
      {
        host,
        port,
        secure: tls === 'implicit',
        requireTLS: tls === 'starttls',
        ignoreTLS: tls === 'none',
        auth,
        tls: ca ? { ca } : undefined,
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        dnsTimeout: timeoutMs,
        socketTimeout: timeoutMs,
        disableFileAccess: true,
        disableUrlAccess: true,
      },
      { from },
    );
  }

  async send({ to, subject, body }: SendMailParams): Promise<void> {
    await this.deliver(to, subject, { text: body });
  }

  async sendTemplate(to: string, subject: string, templateName: string, context: Record<string, unknown>): Promise<void> {
    await this.deliver(to, subject, this.templateService.render(templateName, context));
  }

  private async deliver(to: string, subject: string, content: { text: string; html?: string }): Promise<void> {
    try {
      // As an object, because a comma in a plain text would make two recipients of it.
      await this.transport.sendMail({ to: { name: '', address: stripCrLf(to) }, subject: stripCrLf(subject), text: content.text, html: content.html });
    } catch (err) {
      this.logger.error(`SMTP send failed for to=${stripCrLf(to)}: ${err instanceof Error ? err.message : 'unknown error'}`);
      throw err;
    }
  }
}
