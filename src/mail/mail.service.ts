export interface SendMailParams {
  to: string;
  subject: string;
  body: string;
}

export abstract class MailService {
  /**
   * Whether mails go anywhere. False for the log mailer: its `send` succeeds, but nobody gets
   * anything, so what we tell the user must not depend on `send` alone.
   */
  abstract readonly delivers: boolean;

  /** Whether an administrator gets to see the links for other people, because this installation has said that it sends no mail. */
  readonly handsOutLinks?: boolean;

  abstract send(params: SendMailParams): Promise<void>;

  /**
   * Render `templateName` (via EmailTemplateService) and deliver it. Every
   * provider implements this — not just SesMailerService — so consumers can
   * depend on the abstract `MailService` token alone (never a concrete
   * class) and still reach the branded MJML/Handlebars templates regardless
   * of which provider is selected. LogMailerService renders for validation
   * but logs only identifying metadata, matching send()'s existing
   * body-omission convention.
   */
  abstract sendTemplate(to: string, subject: string, templateName: string, context: Record<string, unknown>): Promise<void>;
}
