import { cpuSeconds } from '../../../../test/helpers/cpuSeconds.js';
import { hideInError } from '../../../shared/hideInError.js';
import { hideSecretsInField, hideSecretsInValue } from './config-secrets.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL, secretKind } from './secret-pattern-detector.js';

/** What a webhook or a vendor sends is cleaned for people who only read, in the process that serves everybody. */
describe('long texts of strangers (svc-968-01, svc-968-02)', () => {
  it('takes time in proportion to a text with many credentials of curl', () => {
    const text = `curl ${'-u a:b1 token=ab1 '.repeat(22_000)}`; // 400 KB
    // The quadratic version took a second for 200 KB, and four times that for this.
    expect(cpuSeconds(() => hideSecretsInValue(text), 1)).toBeLessThan(1);
    expect(hideSecretsInValue(text)).not.toMatch(/b1/);
  });

  it.each(['https://a.invalid/x', 'a:(b)', 'a"b', '{x', "it's"])('takes no time for blanks before %s (svc-968-06)', (word) => {
    // 2,500 of them took 4 to 8 seconds, and the time grew with the cube of their number.
    for (const blank of [' ', '\n', '\t', '\u00a0', ' \n']) {
      const text = `${blank.repeat(3_000)}${word}`;
      for (const clean of [() => hideSecretsInValue(text), () => hideSecretsInValue({ body: text }, undefined, true), () => hideInError(text)]) expect(cpuSeconds(clean, 0.3)).toBeLessThan(0.3);
    }
  });

  it('an error with many words that a credential could follow is read once (svc-968-08)', () => {
    const words = Array.from({ length: 100_000 }, (_, i) => `w${i}`).join(' ');
    for (const text of ['Token: ab ab '.repeat(80_000), words]) {
      const error = `${text} postgres://ann:hunter2pw@db.invalid/x`;
      expect(hideInError(error)).toBe(`${text} ${SECRET_REDACTION_SENTINEL}`);
      expect(cpuSeconds(() => hideInError(error), 0.5)).toBeLessThan(0.5);
    }
  });

  it('takes little time for a list of 100,000 texts that begin like JSON (svc-968-07)', () => {
    const list = JSON.stringify(Array.from({ length: 100_000 }, () => '{{x}}abc'));
    expect(cpuSeconds(() => hideSecretsInValue(list), 1)).toBeLessThan(1);
    expect(hideSecretsInValue(list)).toBe(list);
  });

  it('a form with blanks around it is still one', () => {
    expect(hideSecretsInValue(' \n user=ann&password=zq7secret \n ')).toBe(` \n user=ann&password=${SECRET_REDACTION_SENTINEL} \n `);
  });

  it('hides a password of curl that lies inside another credential once', () => {
    expect(hideSecretsInValue('curl -H "X-Api-Key: 9fK2mQ7x -u ann:pw1x" https://a.invalid')).toBe(`curl -H "X-Api-Key: ${SECRET_REDACTION_SENTINEL}" https://a.invalid`);
  });

  it('hides the password of curl before, beside and after another credential', () => {
    const mark = SECRET_REDACTION_SENTINEL;
    expect(hideSecretsInValue('curl -u ann:pw1x -H "X-Api-Key: 9fK2mQ7x" https://a.invalid -u bob:pw2x')).toBe(`curl -u ann:${mark} -H "X-Api-Key: ${mark}" https://a.invalid -u bob:${mark}`);
  });

  const half = 'aB3dE6gH9k'.repeat(360_000);
  const run = 'aB3dE6gH9k'.repeat(700_000); // 7 MB without a space
  it.each<[string, (text: string) => unknown]>([
    ['a value', (text) => hideSecretsInValue(text)],
    ['the inputs of a run', (text) => hideSecretsInValue({ body: text }, undefined, true)],
    ['a field', (text) => hideSecretsInField(undefined, text).hidden],
    ['an error', hideInError],
    ['a text', redactSecretsFromText],
  ])('%s of 7 MB without a space is hidden, and is no error', (_name, clean) => {
    for (const text of [run, `see ${run}`, `Bearer ${run}`, `password=${run}`, `${run}=`, '%'.repeat(7_000_000), `${half}{{ x }}${half}`, `${half}\uFEFF${half}`, `Bearer ${'a1"'.repeat(4_000_000)}`]) {
      expect(() => clean(text)).not.toThrow();
    }
    expect(JSON.stringify(clean(`see ${run}`)).length).toBeLessThan(100);
  });

  it('so is one that is the name of a member', () => {
    expect(JSON.stringify(hideSecretsInValue({ [run]: 1, list: [`{"${run}":1}`] })).length).toBeLessThan(10_000_000);
    expect(hideSecretsInValue(`{"${run}":1}`)).toBe(SECRET_REDACTION_SENTINEL);
  });

  it('hides a run from 4 million characters on, long before an expression throws', () => {
    expect(secretKind('.'.repeat(4_000_001))).toBe('entropy');
    expect(secretKind('.'.repeat(3_999_999))).toBeNull();
    expect(secretKind(`${'. '.repeat(2_500_000)}`)).toBeNull();
  });

  it('a sentence that begins with Bearer is no token', () => {
    expect(secretKind('Bearer authentication required')).toBeNull();
    expect(secretKind('Bearer authentication')).toBe('pattern');
  });

  it('keeps JSON of 5 MB that has no space, as data and as a text', () => {
    const text = JSON.stringify(Array.from({ length: 200_000 }, (_, i) => ({ order: i, state: 'open' })));
    expect(text.length).toBeGreaterThan(5_000_000);
    expect(hideSecretsInValue(text)).toBe(text);
    expect(redactSecretsFromText(text)).toBe(text);
  });

  it('keeps an ordinary text of 3 MB', () => {
    const text = 'The order was sent to the customer. '.repeat(85_000);
    expect(hideSecretsInValue(text)).toBe(text);
    expect(hideInError(text)).toBe(text);
  });
});
