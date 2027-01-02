import { isDeployedEnv } from '../shared/config/isDeployedEnv.js';
import { readSmtpConfig } from './smtpConfig.js';

/**
 * Refuse to boot in a deployed env (production or staging) if no real mail
 * provider is selected. The default LogMailerService writes email metadata to
 * stdout — and historically wrote bodies (including password-reset tokens).
 * Even with bodies stripped, the log mailer is dev-only and must not run in a
 * deployed env.
 *
 * Widened from production-only to isDeployedEnv() per Flux D Task 27 review
 * (SEV-L1): a staging deploy could previously boot with MAILER_PROVIDER='log'
 * (or unset), silently routing password-reset and credit-alert mail to stdout
 * instead of a real provider, with no boot-time signal.
 */
export function assertMailProductionConfig(): void {
  if (!isDeployedEnv()) return;
  const provider = (process.env.MAILER_PROVIDER ?? '').toLowerCase().trim();
  if (!provider) {
    throw new Error(`FATAL: MAILER_PROVIDER must be set in production (got: <unset>). Set it to smtp or ses, or to none for an installation without email.`);
  }
  if (provider === 'log') {
    throw new Error(`FATAL: MAILER_PROVIDER='log' is the dev log mailer and must not run in production.`);
  }
  if (provider === 'ses') {
    if (!process.env.AWS_REGION) {
      throw new Error(`FATAL: AWS_REGION must be set in production when MAILER_PROVIDER='ses'.`);
    }
    if (!process.env.MAIL_FROM_ADDRESS) {
      throw new Error(`FATAL: MAIL_FROM_ADDRESS must be set in production when MAILER_PROVIDER='ses'.`);
    }
  }
  if (provider === 'smtp') {
    try {
      readSmtpConfig();
    } catch (err) {
      throw new Error(`FATAL: ${(err as Error).message}`, { cause: err });
    }
  }
}
