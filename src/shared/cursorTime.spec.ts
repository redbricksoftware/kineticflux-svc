import { isCursorTime } from './cursorTime.js';

describe('isCursorTime', () => {
  it.each(['2026-02-28T23:59:59.123456Z', '2026-02-28T23:59:59.123Z'])('takes %s', (text) => expect(isCursorTime(text)).toBe(true));
  it.each(['2026', '1', '', '2026-02-30T10:00:00.000000Z', '2026-13-01T10:00:00.000Z', '0000-01-01T10:00:00.000Z', '2026-01-01T24:00:00.000Z', '2026-01-01T10:00:00Z', "2026-01-01T10:00:00.000Z'"])('refuses %j', (text) =>
    expect(isCursorTime(text)).toBe(false),
  );
});
