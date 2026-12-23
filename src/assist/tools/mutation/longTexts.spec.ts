import { hideInError } from '../../../flows/services/flowSecretsForReaders.js';
import { hideSecretsInField, hideSecretsInValue } from './config-secrets.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL } from './secret-pattern-detector.js';

/** What a webhook or a vendor sends is cleaned for people who only read, in the process that serves everybody. */
describe('long texts of strangers (svc-968-01, svc-968-02)', () => {
  it('takes time in proportion to a text with many credentials of curl', () => {
    const text = `curl ${'-u a:b1 token=ab1 '.repeat(22_000)}`; // 400 KB
    const started = performance.now();
    const hidden = hideSecretsInValue(text) as string;
    // The quadratic version took a second for 200 KB, and four times that for this.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(hidden).not.toMatch(/b1/);
  });

  it('hides the password of curl before, beside and after another credential', () => {
    const mark = SECRET_REDACTION_SENTINEL;
    expect(hideSecretsInValue('curl -u ann:pw1x -H "X-Api-Key: 9fK2mQ7x" https://a.invalid -u bob:pw2x')).toBe(`curl -u ann:${mark} -H "X-Api-Key: ${mark}" https://a.invalid -u bob:${mark}`);
  });

  const run = 'aB3dE6gH9k'.repeat(700_000); // 7 MB without a space
  it.each<[string, (text: string) => unknown]>([
    ['a value', (text) => hideSecretsInValue(text)],
    ['the inputs of a run', (text) => hideSecretsInValue({ body: text }, undefined, true)],
    ['a field', (text) => hideSecretsInField(undefined, text).hidden],
    ['an error', hideInError],
    ['a text', redactSecretsFromText],
  ])('%s of 7 MB without a space is hidden, and is no error', (_name, clean) => {
    for (const text of [run, `see ${run}`, `Bearer ${run}`, `password=${run}`, `${run}=`, '%'.repeat(7_000_000)]) {
      expect(() => clean(text)).not.toThrow();
    }
    expect(JSON.stringify(clean(`see ${run}`)).length).toBeLessThan(100);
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
