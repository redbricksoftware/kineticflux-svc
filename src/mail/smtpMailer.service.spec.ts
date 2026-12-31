import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:net';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { LOCALHOST_TLS_CERT as cert, LOCALHOST_TLS_KEY as key } from '../../test/fixtures/localhostTls.js';
import { EmailTemplateService } from './emailTemplate.service.js';
import { SmtpMailerService } from './smtpMailer.service.js';

interface Received {
  from: string;
  to: string[];
  user: unknown;
  secure: boolean;
  raw: string;
}

const PASSWORD = 'not-a-real-password';
const SMTP_ENV = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_TLS', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM_ADDRESS'] as const;

/** Against a real SMTP server on this machine. */
describe('SmtpMailerService', () => {
  const saved = { ...process.env };
  const received: Received[] = [];
  const open: Array<{ close(done: () => void): unknown }> = [];

  /** Starts a server and points the settings at it. */
  async function server(options: SMTPServerOptions = {}, env: Partial<Record<(typeof SMTP_ENV)[number], string>> = {}): Promise<void> {
    const smtp = new SMTPServer({
      cert,
      key,
      authOptional: true,
      onAuth: (auth, _session, done) => (auth.password === PASSWORD ? done(null, { user: auth.username }) : done(new Error('Invalid login'))),
      onData: (stream, session, done) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          const { mailFrom, rcptTo } = session.envelope;
          received.push({ from: mailFrom ? mailFrom.address : '', to: rcptTo.map((r) => r.address), user: session.user, secure: session.secure, raw: Buffer.concat(chunks).toString('utf8') });
          done();
        });
      },
      ...options,
    });
    smtp.on('error', () => undefined); // a client that hangs up, as after a refused certificate
    await new Promise<void>((ready) => smtp.listen(0, '127.0.0.1', ready));
    open.push(smtp);
    settings((smtp.server.address() as AddressInfo).port, env);
  }

  function settings(port: number, env: Partial<Record<(typeof SMTP_ENV)[number], string>> = {}): void {
    for (const name of SMTP_ENV) delete process.env[name];
    Object.assign(process.env, { SMTP_HOST: 'localhost', SMTP_PORT: String(port), MAIL_FROM_ADDRESS: 'Kinetic Flux <noreply@example.com>', ...env });
  }

  const mailer = (ca: string | undefined = cert): SmtpMailerService => new SmtpMailerService(new EmailTemplateService(), ca);
  const mail = { to: 'jane@example.com', subject: 'Set your password', body: 'Here: https://app.example.com/reset#token=abc.def\n\nSecond paragraph.' };

  afterEach(async () => {
    received.length = 0;
    await Promise.all(open.splice(0).map((s) => new Promise<void>((done) => void s.close(done))));
    process.env = { ...saved };
  });

  it('delivers over an encrypted connection, signed in', async () => {
    await server({}, { SMTP_USER: 'mailer', SMTP_PASSWORD: PASSWORD });
    await mailer().send(mail);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ from: 'noreply@example.com', to: ['jane@example.com'], user: 'mailer', secure: true });
    expect(received[0].raw).toMatch(/^From: Kinetic Flux <noreply@example\.com>\r$/m);
    expect(received[0].raw).toMatch(/^Subject: Set your password\r$/m);
    expect(received[0].raw).toContain('https://app.example.com/reset#token=abc.def');
  });

  it('delivers where the connection is encrypted from the start, as on port 465', async () => {
    await server({ secure: true }, { SMTP_TLS: 'implicit' });
    await mailer().send(mail);
    expect(received).toHaveLength(1);
    expect(received[0].secure).toBe(true);
  });

  it('sends nothing to a server that offers no encryption', async () => {
    await server({ hideSTARTTLS: true, disabledCommands: ['STARTTLS'] });
    await expect(mailer().send(mail)).rejects.toThrow();
    expect(received).toEqual([]);
  });

  it('sends nothing to a server with a certificate that nobody vouches for', async () => {
    await server();
    await expect(new SmtpMailerService(new EmailTemplateService()).send(mail)).rejects.toThrow(/certificate/i);
    expect(received).toEqual([]);
  });

  it('sends without encryption only when told to, as to a mail catcher on this machine', async () => {
    await server({ hideSTARTTLS: true, disabledCommands: ['STARTTLS'] }, { SMTP_TLS: 'none' });
    await mailer().send(mail);
    expect(received).toHaveLength(1);
    expect(received[0].secure).toBe(false);
  });

  it('fails when the password is wrong, and does not repeat it', async () => {
    await server({}, { SMTP_USER: 'mailer', SMTP_PASSWORD: 'wrong-password-123' });
    const error = await mailer()
      .send(mail)
      .then(
        () => undefined,
        (err: unknown) => err as Error,
      );
    expect(error?.message).toMatch(/Invalid login/i);
    expect(error?.message).not.toContain('wrong-password-123');
    expect(received).toEqual([]);
  });

  it('fails when the server refuses the recipient', async () => {
    await server({ onRcptTo: (_address, _session, done) => done(new Error('no such mailbox')) });
    await expect(mailer().send(mail)).rejects.toThrow(/no such mailbox/);
  });

  it('gives up on a server that says nothing', async () => {
    const silent: Server = createServer((socket) => socket.on('error', () => undefined));
    await new Promise<void>((ready) => silent.listen(0, '127.0.0.1', ready));
    open.push(silent);
    settings((silent.address() as AddressInfo).port);
    await expect(new SmtpMailerService(new EmailTemplateService(), cert, 200).send(mail)).rejects.toThrow(/timeout|never received/i);
  });

  it('adds no header and no recipient from what somebody else chose', async () => {
    await server();
    await mailer().send({ to: 'jane@example.com', subject: 'Hello\r\nBcc: eve@example.com', body: 'x' });
    await mailer()
      .send({ to: 'jane@example.com, eve@example.com', subject: 'x', body: 'x' })
      .catch(() => undefined);
    await mailer()
      .send({ to: 'jane@example.com\r\nBcc: eve@example.com', subject: 'x', body: 'x' })
      .catch(() => undefined);
    expect(received.flatMap((r) => r.to)).not.toContain('eve@example.com');
    expect(received[0].raw).not.toMatch(/^Bcc:/im);
    expect(received[0].to).toEqual(['jane@example.com']);
  });

  it('sends a template as HTML and as text', async () => {
    await server();
    await mailer().sendTemplate('jane@example.com', 'Credits', 'credit-threshold', { orgName: 'Acme Corp', periodKey: '2026-07', percent: 80 });
    expect(received).toHaveLength(1);
    expect(received[0].raw).toMatch(/Content-Type: multipart\/alternative/);
    expect(received[0].raw).toMatch(/Content-Type: text\/html/);
    expect(received[0].raw).toMatch(/Content-Type: text\/plain/);
  });
});
