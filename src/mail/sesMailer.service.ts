import { Injectable, Logger } from '@nestjs/common';
import { SendEmailCommand, SendEmailCommandInput, SESClient } from '@aws-sdk/client-ses';
import { MailService, SendMailParams } from './mail.service.js';
import { EmailTemplateService } from './emailTemplate.service.js';
import { stripCrLf } from './safe-mail-text.helper.js';
import { AWS_CLIENT_BOUNDS } from '../shared/aws/awsClientBounds.js';

/**
 * Real SES transport for MailService. Port of projulous-svc's
 * `utils/email/awsSES.service.ts`, adapted to:
 *  - the abstract `MailService.send({to,subject,body})` contract (single
 *    Text part — keeps existing plain-text callers like auth.service.ts's
 *    password-reset email working unchanged), and
 *  - the default AWS credential provider chain (IAM role) instead of
 *    explicit accessKey/secretAccessKey — no long-lived keys stored anywhere.
 *
 * `sendTemplate()` implements the abstract `MailService.sendTemplate()`
 * contract: it uses the injected EmailTemplateService to render a compiled
 * MJML/Handlebars template and deliver it as a proper multipart (Html +
 * Text) SES message. Consumers reach this through the abstract MailService
 * token like any other method — no concrete-class injection needed.
 */
@Injectable()
export class SesMailerService extends MailService {
  readonly delivers = true;
  private readonly logger = new Logger(SesMailerService.name);
  private readonly client: SESClient;
  private readonly fromAddress: string;

  constructor(private readonly templateService: EmailTemplateService) {
    super();
    const region = process.env.AWS_REGION;
    if (!region) {
      throw new Error("SesMailerService: AWS_REGION must be set when MAILER_PROVIDER='ses'.");
    }
    const fromAddress = process.env.MAIL_FROM_ADDRESS;
    if (!fromAddress) {
      throw new Error("SesMailerService: MAIL_FROM_ADDRESS must be set when MAILER_PROVIDER='ses'.");
    }
    this.fromAddress = fromAddress;
    // Credentials resolved from the default AWS provider chain (IAM role) —
    // deliberately no `credentials:` override here.
    // RES-SVC-10: this client shipped with smithy's defaults — no request
    // timeout — so a stalled SES socket held the awaiting caller (password
    // reset, invite) until OS TCP teardown.
    // A request that timed out is tried again, and SES has no key to know the mail by: it
    // could be sent twice. So here the timeout only logs.
    this.client = new SESClient({ region, ...AWS_CLIENT_BOUNDS, requestHandler: { ...AWS_CLIENT_BOUNDS.requestHandler, throwOnRequestTimeout: false } });
  }

  async send(params: SendMailParams): Promise<void> {
    const input: SendEmailCommandInput = {
      Source: this.fromAddress,
      Destination: { ToAddresses: [stripCrLf(params.to)] },
      Message: {
        Subject: { Data: stripCrLf(params.subject), Charset: 'UTF-8' },
        Body: { Text: { Data: params.body, Charset: 'UTF-8' } },
      },
    };

    this.logger.debug(`Sending SES email to=${params.to}`);
    try {
      await this.client.send(new SendEmailCommand(input));
    } catch (err) {
      this.logger.error(`SES send failed for to=${params.to}: ${err instanceof Error ? err.message : 'unknown error'}`);
      throw err;
    }
  }

  /** Render `templateName` via EmailTemplateService and deliver as a multipart (Html + Text) SES message. */
  async sendTemplate(to: string, subject: string, templateName: string, context: Record<string, unknown>): Promise<void> {
    const { html, text } = this.templateService.render(templateName, context);

    const input: SendEmailCommandInput = {
      Source: this.fromAddress,
      Destination: { ToAddresses: [stripCrLf(to)] },
      Message: {
        Subject: { Data: stripCrLf(subject), Charset: 'UTF-8' },
        Body: {
          Html: { Data: html, Charset: 'UTF-8' },
          Text: { Data: text, Charset: 'UTF-8' },
        },
      },
    };

    this.logger.debug(`Sending SES templated email (${templateName}) to=${to}`);
    try {
      await this.client.send(new SendEmailCommand(input));
    } catch (err) {
      this.logger.error(`SES templated send failed for to=${to} template=${templateName}: ${err instanceof Error ? err.message : 'unknown error'}`);
      throw err;
    }
  }
}
