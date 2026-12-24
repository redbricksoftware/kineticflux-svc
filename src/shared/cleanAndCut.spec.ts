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

  it('leaves out the word that is split, a mark as well', () => {
    expect(cleanAndCut('cannot reach postgres://app:hunter2pw9@db.invalid:5432/orders', 30)).toBe('cannot reach [REDACTED]');
    expect(cleanAndCut('cannot reach postgres://app:hunter2pw9@db.invalid:5432/orders', 20)).toBe('cannot reach ');
    expect(cleanAndCut('cannot reach db.invalid:5432/orders', 30)).toBe('cannot reach ');
    expect(cleanAndCut('{"error":"invalid_grant","hint":"password=hunter2pw9"}', 45)).toBe('{"error":"invalid_grant","hint":"');
  });

  // The long credential becomes one short mark, so what stands at the end of what is read is shown.
  describe.each([100, 300])('at the end of what is read, with a limit of %i', (max) => {
    const readEnd = readLengthFor(max) - 1;
    const words = 'word '.repeat(8);
    /** A text in which the first `inside` characters of a second credential are read. */
    const crossing = (inside: number) => {
      const long = 'sk_live_'.padEnd(readEnd - inside - words.length - 1, 'aB3dE6gH9k');
      return `${long} ${words}${KEY} was refused`;
    };
    const everyPart = Array.from({ length: KEY.length - 1 }, (_, i) => i + 1);

    it('shows no part of a credential when the whole text is given', () => {
      for (const inside of everyPart) expect(cleanAndCut(crossing(inside), max)).toBe(`[REDACTED] ${words}`);
    });

    it('shows none when only `readLengthFor` characters come from the database', () => {
      for (const inside of everyPart) expect(cleanAndCut(crossing(inside).slice(0, readLengthFor(max)), max)).toBe(`[REDACTED] ${words}`);
    });
  });

  // Credentials that only the name beside them gives away. `part` is the shortest piece that must not be seen.
  const NAMED = [
    'token=hunter2pw9',
    '{"password":"hunter2pw9","n":1}',
    'X-Api-Key: hunter2pw9',
    'curl -u app:hunter2pw9 https://a.invalid',
    'postgres://app:hunter2pw9@db.invalid/orders',
    'Authorization: Token hunter2pw9',
    '[{"name":"X-Api-Key","value":"hunter2pw9"}]',
    '<password>hunter2pw9</password>',
    'Cookie: sid=hunter2pw9',
  ];
  const part = /hun|r2pw|pw9/;

  it.each(NAMED)('shows no part of %s, wherever the cut is', (named) => {
    for (let at = 0; at <= 110; at++) {
      const lead = 'word '.repeat(30).slice(0, Math.max(0, at - 1)) + (at > 0 ? '\n' : '');
      expect(cleanAndCut(`${lead}${named}\n${'more '.repeat(30)}`, 100)).not.toMatch(part);
    }
  });

  it.each(NAMED)('shows no part of %s, wherever the reading ends', (named) => {
    // What is hidden before it makes the text so short that the end of what is read is shown.
    const end = readLengthFor(100) - 1;
    for (let from = end - named.length - 1; from <= end; from++) {
      // One long credential up to there, so that no blank is left for the cut.
      const lead = `${'sk_live_'.padEnd(from - 1, 'aB3dE6gH9k')}\n`;
      expect(lead).toHaveLength(from);
      expect(cleanAndCut(`${lead}${named}\n${'more '.repeat(30)}`, 100)).not.toMatch(part);
    }
  });

  it.each(NAMED)('shows no part of %s right behind a sentence without spaces, wherever the cut is (svc-977-01)', (named) => {
    for (let at = 0; at <= 110; at++) {
      const text = cleanAndCut(`${'接続できません。'.repeat(15).slice(0, at)}${named}\n${'more '.repeat(30)}`, 100);
      expect(text).not.toMatch(part);
    }
  });

  it.each(['postgres://app:Qz7hW3漢x9@db.invalid/orders', '{"password":"Qz7hW3漢x9"}', 'token=Qz7hW3漢x9'])('shows no start of %s, wherever the reading ends (svc-981-02)', (named) => {
    const end = readLengthFor(100) - 1;
    for (let from = end - named.length - 1; from <= end; from++) {
      // One long credential up to there, so that no blank is left for the cut.
      const lead = `${'sk_live_'.padEnd(from - 1, 'aB3dE6gH9k')}\n`;
      expect(cleanAndCut(`${lead}${named}\n${'more '.repeat(30)}`, 100)).not.toMatch(/Qz7|W3|漢|x9/);
    }
  });

  it('keeps a long sentence without spaces when the reading ends inside it (svc-981-02)', () => {
    const japanese = '接続できませんでした。'.repeat(2000);
    expect(cleanAndCut(japanese, 100)).toBe(japanese.slice(0, 100));
    const long = `sk_live_${'aB3dE6gH9k'.repeat(400)}`;
    expect(cleanAndCut(`${long} ${japanese}`, 100)).toBe(`[REDACTED] ${japanese}`.slice(0, 100));
  });

  it('hides all of a word when only its start gives the secret away', () => {
    expect(cleanAndCut('refused: password=漢字hunter2pw9', 100)).toBe('refused: password=[REDACTED]');
    expect(cleanAndCut('refused: password=hunter漢字2pw9 now', 100)).not.toMatch(/hun|2pw|漢/);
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
    expect(cleanAndCut(`接続できません：postgres://app:hunter2pw9@db.invalid/orders`, 30)).toBe('接続できません[REDACTED]');
    expect(cleanAndCut(`接続できません：postgres://app:hunter2pw9@db.invalid/orders`, 15)).toBe('接続できません');
    expect(cleanAndCut('refused: password=geheimö2pw9', 26)).toBe('refused: ');
  });

  it.each(['§', '·', '–', '…', '’', '«', '¿', '€'])('shows no start of a password with a "%s" in it (svc-967-04)', (sign) => {
    expect(cleanAndCut(`refused: password=geheim${sign}2pw9`, 26)).toBe('refused: ');
  });

  it.each(['。', '、', '」', '・', 'ー'])('can cut after "%s", which only scripts without spaces have', (sign) => {
    expect(cleanAndCut(`接続できません${sign}postgres://app:hunter2pw9@db.invalid/orders`, 30)).toBe(`接続できません${sign}[REDACTED]`);
    expect(cleanAndCut(`接続できません${sign}postgres://app:hunter2pw9@db.invalid/orders`, 15)).toBe(`接続できません${sign}`);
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

it('keeps the lines around a password with a blank before it (svc-1023-01)', () => {
  expect(cleanAndCut('refused\nPasswort: kX9qLmZ2p\ntry again', 100)).toBe('refused\nPasswort: [REDACTED]\ntry again');
});
