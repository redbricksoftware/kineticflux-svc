import { hideInMessage, WITHOUT_SPACES } from './hideInError.js';

/** Longer than any credential. What of it is read beyond the cut shows whether one crosses it. */
const LOOKAHEAD = 8000;
/** Longer than a password with the address or the name before it. */
const LONGEST_AT_END = 1000;

/** How much of a text `cleanAndCut` needs, for who reads it from the database: the last character says that there is more. */
export const readLengthFor = (max: number): number => max + LOOKAHEAD + 1;

/** After what a text can be cut without splitting a word. JSON often has no spaces, so also after a double quotation mark. */
const WORD_END = new RegExp(`[\\s"]|${WITHOUT_SPACES.source}`, 'u');

/** The text up to the last place where a word ends. */
function withoutLastWord(text: string): string {
  let end = text.length;
  while (end > 0 && !WORD_END.test(text[end - 1])) end--;
  return text.slice(0, end);
}

/**
 * Where the text ends that is safe to show although the reading stopped inside it: a password that begins
 * there was not recognized, also one with a letter after which `WORD_END` would cut (svc-981-02).
 */
function endOfWhatWasRead(text: string): number {
  const first = Math.max(0, text.length - LONGEST_AT_END);
  let end = text.length;
  while (end > first && !/[\s"]/.test(text[end - 1])) end--;
  return end;
}

/**
 * A text of others (an error, the answer of a vendor) for a log, a column or a page: without
 * credentials, and no longer than `max`, together with the `suffix` it gets when it is cut. In this
 * order, since a part of a credential has no longer the form of one, and nothing that cleans the text
 * later recognizes it (svc-953-01, svc-954-01). For the same reason the word that the cut splits is left
 * out: a later rule may know more forms. What is left of a text that is one long word is `suffix` or `…`.
 */
export function cleanAndCut(text: string, max: number, suffix = '', sizeOf = (value: string): number => value.length): string {
  const read = text.slice(0, max + LOOKAHEAD);
  const clean = hideInMessage(read);
  if (read.length === text.length && sizeOf(clean) <= max) return clean;
  let shown = withoutLastWord(clean.slice(0, read.length < text.length ? Math.min(max, endOfWhatWasRead(clean)) : max));
  while (shown && sizeOf(shown + suffix) > max) shown = withoutLastWord(shown.slice(0, -1));
  return shown + suffix || '…';
}
