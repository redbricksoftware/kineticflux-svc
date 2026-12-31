import { readSmtpConfig } from './smtpConfig.js';

const base = { SMTP_HOST: 'smtp.example.com', MAIL_FROM_ADDRESS: 'noreply@example.com' };

describe('readSmtpConfig', () => {
  it('needs only a host and a sender: port 587, and the connection has to become encrypted', () => {
    expect(readSmtpConfig(base)).toEqual({ host: 'smtp.example.com', port: 587, tls: 'starttls', auth: undefined, from: 'noreply@example.com' });
  });

  it('takes port 465 as encrypted from the start, unless told otherwise', () => {
    expect(readSmtpConfig({ ...base, SMTP_PORT: '465' })).toMatchObject({ port: 465, tls: 'implicit' });
    expect(readSmtpConfig({ ...base, SMTP_PORT: '465', SMTP_TLS: 'starttls' })).toMatchObject({ tls: 'starttls' });
  });

  it('keeps the password as it is, and takes blank settings as not set', () => {
    expect(readSmtpConfig({ ...base, SMTP_USER: 'u', SMTP_PASSWORD: ' p w ' }).auth).toEqual({ user: 'u', pass: ' p w ' });
    expect(readSmtpConfig({ ...base, SMTP_PORT: '', SMTP_TLS: ' ', SMTP_USER: '', SMTP_PASSWORD: '' })).toMatchObject({ port: 587, tls: 'starttls', auth: undefined });
  });

  it.each([
    ['no host', { SMTP_HOST: ' ' }, /SMTP_HOST/],
    ['no sender', { MAIL_FROM_ADDRESS: '' }, /MAIL_FROM_ADDRESS/],
    ['a port that is no number', { SMTP_PORT: '58x' }, /SMTP_PORT/],
    ['a port that does not exist', { SMTP_PORT: '70000' }, /SMTP_PORT/],
    ['an unknown kind of encryption', { SMTP_TLS: 'true' }, /SMTP_TLS.*starttls.*implicit.*none/],
    ['a user without a password', { SMTP_USER: 'u' }, /SMTP_PASSWORD/],
    ['a password without a user', { SMTP_PASSWORD: 'secret-value' }, /SMTP_USER/],
    ['a password over an open connection', { SMTP_TLS: 'none', SMTP_USER: 'u', SMTP_PASSWORD: 'secret-value' }, /SMTP_TLS/],
  ])('refuses %s', (_what, env, message) => {
    expect(() => readSmtpConfig({ ...base, ...env })).toThrow(message);
    expect(() => readSmtpConfig({ ...base, ...env })).not.toThrow(/secret-value/);
  });
});
