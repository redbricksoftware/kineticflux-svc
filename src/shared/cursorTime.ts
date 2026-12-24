const CURSOR_TIME = /^(?!0000)\d{4}-\d\d-(\d\d)T\d\d:\d\d:\d\d\.\d{3}(?:\d{3})?Z$/;

/**
 * Whether a time from a cursor is one that we may have written: with milli- or microseconds, as `to_char` or
 * `toISOString` do. The day must exist too: `Date` makes March 2 of February 30, and Postgres refuses it.
 */
export const isCursorTime = (text: string): boolean => new Date(text).getUTCDate() === Number(CURSOR_TIME.exec(text)?.[1]);
