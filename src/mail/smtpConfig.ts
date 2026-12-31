/**
 * How the connection to the SMTP server is encrypted:
 *  - `starttls`: it starts open and has to become encrypted before anything is sent (port 587);
 *  - `implicit`: encrypted from the first byte (port 465);
 *  - `none`: never, for a mail catcher on the same machine or a relay in a network of your own.
 */
export type SmtpTls = 'starttls' | 'implicit' | 'none';

export interface SmtpConfig {
  host: string;
  port: number;
  tls: SmtpTls;
  auth?: { user: string; pass: string };
  from: string;
}

const isSmtpTls = (value: string): value is SmtpTls => ['starttls', 'implicit', 'none'].includes(value);

/** Throws on settings that cannot work or would send a password in the open. No message holds a password. */
export function readSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig {
  const read = (name: string): string | undefined => env[name]?.trim() || undefined;
  const required = (name: string): string => {
    const value = read(name);
    if (!value) throw new Error(`${name} must be set when MAILER_PROVIDER='smtp'.`);
    return value;
  };

  const host = required('SMTP_HOST');
  const from = required('MAIL_FROM_ADDRESS');

  const port = Number(read('SMTP_PORT') ?? 587);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('SMTP_PORT must be a port number, such as 587.');

  const tls = read('SMTP_TLS')?.toLowerCase() ?? (port === 465 ? 'implicit' : 'starttls');
  if (!isSmtpTls(tls)) throw new Error("SMTP_TLS must be 'starttls', 'implicit' or 'none'.");

  const user = read('SMTP_USER');
  const pass = env.SMTP_PASSWORD || undefined; // not trimmed: a blank can be part of it
  if (user && !pass) throw new Error('SMTP_PASSWORD must be set together with SMTP_USER.');
  if (pass && !user) throw new Error('SMTP_USER must be set together with SMTP_PASSWORD.');
  if (user && tls === 'none') throw new Error("SMTP_TLS='none' would send SMTP_PASSWORD unencrypted. Use 'starttls' or 'implicit', or leave out SMTP_USER and SMTP_PASSWORD.");

  return { host, port, tls, auth: user && pass ? { user, pass } : undefined, from };
}
