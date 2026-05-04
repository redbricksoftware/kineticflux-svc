/**
 * Refuse to boot in production if no real mail provider is selected.
 * The default LogMailerService writes email metadata to stdout — and
 * historically wrote bodies (including password-reset tokens). Even with
 * bodies stripped, the log mailer is dev-only and must not run in prod.
 */
export function assertMailProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;
  const provider = (process.env.MAILER_PROVIDER ?? '').toLowerCase().trim();
  if (!provider) {
    throw new Error(`FATAL: MAILER_PROVIDER must be set in production (got: <unset>).`);
  }
  if (provider === 'log') {
    throw new Error(`FATAL: MAILER_PROVIDER='log' is the dev log mailer and must not run in production.`);
  }
}
