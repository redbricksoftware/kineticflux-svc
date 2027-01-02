import { Injectable } from '@nestjs/common';
import { MailService } from './mail.service.js';

/**
 * `MAILER_PROVIDER=none`: an installation that says it sends no mail. Links for people are then shown to
 * the administrator who asked for them, to pass on by another way. What else would be mailed is dropped.
 */
@Injectable()
export class NoMailerService extends MailService {
  readonly delivers = false;
  override readonly handsOutLinks = true;

  send(): Promise<void> {
    return Promise.resolve();
  }

  sendTemplate(): Promise<void> {
    return Promise.resolve();
  }
}
