import { redactSecretsFromText } from '../assist/tools/mutation/secret-pattern-detector.js';

/** Longer than any credential. What of it is read beyond the cut shows whether one crosses it. */
const LOOKAHEAD = 8000;

/** How much of a text `cleanAndCut` needs, for who reads it from the database: the last character says that there is more. */
export const readLengthFor = (max: number): number => max + LOOKAHEAD + 1;

/** The text up to its last space or double quotation mark. No credential has one in it, and JSON often has no spaces. */
function withoutLastWord(text: string): string {
  let end = text.length;
  while (end > 0 && !/[\s"]/.test(text[end - 1])) end--;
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
