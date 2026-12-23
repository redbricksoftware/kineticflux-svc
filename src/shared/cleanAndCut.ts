import { redactSecretsFromText } from '../assist/tools/mutation/secret-pattern-detector.js';

/** Longer than any credential. What of it is read beyond the cut shows whether one crosses it. */
const LOOKAHEAD = 8000;

/** How much of a text `cleanAndCut` needs, for who reads it from the database: the last character says that there is more. */
export const readLengthFor = (max: number): number => max + LOOKAHEAD + 1;

/**
 * After what a text can be cut without splitting a word: a space, a double quotation mark (JSON often has no
 * spaces), and a letter or a mark of a script that is written without spaces, where a whole text would count as
 * one word (svc-963-03). Signs that Western texts have too, such as "§" and "·", are none of these, although
 * Unicode gives some of them to Han as well: a password can have them (svc-967-04).
 */
const WORD_END = /[\s"]|(?![\0-\u0dff\u2000-\u2e7f])[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

/** The text up to the last place where a word ends. */
function withoutLastWord(text: string): string {
  let end = text.length;
  while (end > 0 && !WORD_END.test(text[end - 1])) end--;
  return text.slice(0, end);
}

/**
 * A text of others (an error, the answer of a vendor) for a log, a column or a page: without
 * credentials, and no longer than `max`, together with the `suffix` it gets when it is cut. In this
 * order, since a part of a credential has no longer the form of one, and nothing that cleans the text
 * later recognizes it (svc-953-01, svc-954-01). For the same reason the word that the cut splits is left
 * out: later rules know more forms. What is left of a text that is one long word is `suffix` or `…`.
 */
export function cleanAndCut(text: string, max: number, suffix = '', sizeOf = (value: string): number => value.length): string {
  const read = text.slice(0, max + LOOKAHEAD);
  const clean = redactSecretsFromText(read);
  if (read.length === text.length && sizeOf(clean) <= max) return clean;
  let shown = withoutLastWord(clean.slice(0, max));
  while (shown && sizeOf(shown + suffix) > max) shown = withoutLastWord(shown.slice(0, -1));
  return shown + suffix || '…';
}
