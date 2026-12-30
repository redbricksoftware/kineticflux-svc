import { nameLooksLikeSecret, redactName, redactText, urlTarget } from './templateScanRedaction.js';
import { slowness } from '../../../test/helpers/cpuSeconds.js';

const SECRET = 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS';
const ID = '019f0e1d-7b1c-7c3a-9f2e-3a5b7c9d1e2f';

describe('nameLooksLikeSecret', () => {
  it.each(['e2e-report-distinct-1797950077923', 'max_concurrent_requests_per_organization', 'Content-Security-Policy-Report-Only', 'customerOnboardingSlackNotificationTemplate', 'CUSTOMER_ONBOARDING_NOTIFICATION_CHANNEL_V2'])(
    '%s is made of words',
    (name) => {
      expect(nameLooksLikeSecret(name)).toBe(false);
      expect(redactName(`data.${name}[0]`)).toBe(`data.${name}[0]`);
    },
  );

  it.each([
    SECRET,
    'sk-ant-abcdefghijklmnopqrstuvwxyz',
    `ghp_${'abcdefghijklmnopqr'.repeat(2)}`,
    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
    'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
    'qTzRvKbNwPxLmJhGfDsYcVtQrWkZnBpM',
    'mzqpwlxkrnvbtyghfjdksaeuioqzxcvbnmlk',
    'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZAB-CDEF',
    'a8Fk2-Lp9Qz_7Rt3Xw-Vb6Nm1_Cd4Ys8Gh5Jk0',
  ])('%s is not', (name) => {
    expect(nameLooksLikeSecret(name)).toBe(true);
  });
});

describe('urlTarget', () => {
  it.each([
    ['http://10.0.0.5', 'http://10.0.0.5/'],
    ['http://user:pass@10.0.0.5:8080/hook/T0/B0?token=abc#frag', 'http://10.0.0.5:8080/…'],
    ['http://[::1]/?a=b', 'http://[::1]/…'],
    ['postgres://user:pass@db.internal/main', 'postgres://db.internal/…'],
    ['http://user:pa ss@%%%', 'http://[REDACTED]'],
  ])('%s', (url, target) => {
    expect(urlTarget(url)).toBe(target);
    expect(urlTarget(target)).toBe(target);
  });
});

describe('redactText', () => {
  it.each([
    ['a secret', `Contains ${SECRET}.`, 'Contains [REDACTED].'],
    ['a URL in old findings', 'Private/metadata network target: http://user:pass@10.0.0.5/a?token=abc', 'Private/metadata network target: http://10.0.0.5/…'],
    ['the rest of a URL with a space', 'Private/metadata network target: http://10.0.0.5/a b?token=abc', 'Private/metadata network target: http://10.0.0.5/… b?token=[REDACTED]'],
    ['a URL in JSON', 'the node has {"url":"https://u:p@example.com/x"}', 'the node has {"url":"https://example.com/…'],
    ['an assignment', 'sends password=hunter2, and key="a b" to the host', 'sends password=[REDACTED], and key=[REDACTED] to the host'],
    ['a bearer token', 'Authorization: Bearer aB3xK9qLmZ2p', 'Authorization: Bearer [REDACTED]'],
  ])('%s', (_label, text, redacted) => {
    expect(redactText(text)).toBe(redacted);
    expect(redactText(redacted)).toBe(redacted);
  });

  it('leaves ordinary text alone', () => {
    const text = `Sends customer data from node ${ID} to a third party: check the "url" field, please (edge xy-edge__${ID}structured_output-${ID}input_message).`;
    expect(redactText(text)).toBe(text);
  });

  it('shows no part of a secret that lies across a cut, and takes linear time', () => {
    const filler = 'word '.repeat(200);
    for (let i = 0; i < 60; i++) expect(redactText(`${filler.slice(0, 380 + i)} ${SECRET} ${filler}`)).not.toMatch(/sk-ant|jK0aS/);
    for (const unit of ['-', 'a-', 'a=', 'a://', '"', 'a.']) {
      const start = performance.now();
      redactText(`a${unit.repeat(1_000_000 / unit.length)}a`);
      expect(performance.now() - start).toBeLessThan(500 * slowness());
    }
  });
});

describe('redactName', () => {
  it.each([
    ['a secret', SECRET, '[REDACTED]'],
    ['a bearer token', 'Bearer aB3xK9qLmZ2p', '[REDACTED]'],
    ['a secret in a path', `data.headers.${SECRET}[0].x`, 'data.headers.[REDACTED][0].x'],
    ['a secret in a variable', `{{ ${SECRET} }}`, '{{ [REDACTED] }}'],
    ['a secret after a word', `key ${SECRET}`, 'key [REDACTED]'],
    ['a JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmN', '[REDACTED]'],
    ['a URL', 'https://user:pass@example.com/x?token=abc', 'https://example.com/…'],
  ])('%s', (_label, name, redacted) => {
    expect(redactName(name)).toBe(redacted);
  });

  it.each(['customer.billing_address.postal_code', 'data.rows[12].title', ID, `edge:xy-edge__${ID}structured_output-${ID}input_message`, 'Content-Type', '#channel name'])('leaves %s alone', (name) => {
    expect(redactName(name)).toBe(name);
  });
});
