import { cleanAndCut, readLengthFor } from './cleanAndCut.js';

const KEY = `ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)}`;

describe('cleanAndCut (svc-954-01)', () => {
  it('leaves a short text as it is, but for a credential in it', () => {
    expect(cleanAndCut('', 20)).toBe('');
    expect(cleanAndCut('not found', 9)).toBe('not found');
    expect(cleanAndCut(`token ${KEY} refused`, 100)).toBe('token [REDACTED] refused');
  });

  it.each([60, 80, 95, 99])('shows no part of a credential that crosses the cut (starting at %i)', (at) => {
    const lead = `${'x'.repeat(at - 1)} `;
    const shown = cleanAndCut(`${lead}${KEY} was refused`, 100);
    expect(shown).not.toContain('ghp_');
    expect(shown.startsWith(lead)).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(100);
  });

  it('leaves out the word that is split, for forms that only later rules know', () => {
    expect(cleanAndCut('cannot reach postgres://app:hunter2pw9@db.invalid:5432/orders', 30)).toBe('cannot reach ');
    expect(cleanAndCut('{"error":"invalid_grant","hint":"password=hunter2pw9"}', 45)).toBe('{"error":"invalid_grant","hint":"');
  });

  it('shows no part of one at the end of what is read either', () => {
    const long = `sk_live_${'aB3dE6gH9k'.repeat(792)}`;
    expect(cleanAndCut(`${long} ${'word '.repeat(12)}${KEY}`.padEnd(readLengthFor(100) + 50, ' x'), 100)).not.toContain('ghp_');
    expect(cleanAndCut(`${long} ${'word '.repeat(32)}${KEY}`, 300)).not.toMatch(/ghp_\w/);
  });

  it('says that there was a text when it is one long word', () => {
    expect(cleanAndCut('x'.repeat(50), 20)).toBe('…');
    expect(cleanAndCut('x'.repeat(50), 20, '[cut]')).toBe('[cut]');
  });

  it('keeps the start of a text in a script without spaces (svc-963-03)', () => {
    const japanese = '接続できませんでした。サーバーが応答しません。'.repeat(20);
    expect(cleanAndCut(japanese, 100)).toBe(japanese.slice(0, 100));
    expect(cleanAndCut('ไม่สามารถเชื่อมต่อได้'.repeat(10), 50, '[cut]')).toMatch(/^ไม่สามารถ.{30,}\[cut\]$/);
    // What is split there is still left out, and so is a word with a letter that is not ASCII.
    expect(cleanAndCut(`接続できません：postgres://app:hunter2pw9@db.invalid/orders`, 30)).toBe('接続できません：');
    expect(cleanAndCut('refused: password=geheimö2pw9', 26)).toBe('refused: ');
  });

  it('keeps to the limit with the suffix, in the unit asked for', () => {
    const bytes = (value: string) => Buffer.byteLength(value);
    const shown = cleanAndCut('größe '.repeat(100), 100, '[cut]', bytes);
    expect(shown).toMatch(/^(größe )+\[cut\]$/);
    expect(bytes(shown)).toBeLessThanOrEqual(100);
    expect(bytes(shown)).toBeGreaterThan(85);
    expect(cleanAndCut('größe '.repeat(10), 80, '[cut]', bytes)).toBe('größe '.repeat(10));
  });
});
