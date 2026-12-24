import { hideSecretsInValue } from '../assist/tools/mutation/config-secrets.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../assist/tools/mutation/secret-pattern-detector.js';

export const isRow = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value) as null);

/**
 * A letter or a mark of a script that is written without spaces, where a whole text would count as one word
 * (svc-963-03). Signs that Western texts have too, such as "§" and "·", are none of these, although Unicode
 * gives some of them to Han as well: a password can have them (svc-967-04).
 */
export const WITHOUT_SPACES = /(?![\0-\u0dff\u2000-\u2e7f])[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;
const START_WITHOUT_SPACES = new RegExp(`^(?:${WITHOUT_SPACES.source})+`, 'u');

/**
 * The message of an error, of a vendor or of a log stays readable, without the credentials in it. The
 * words that no name gives away are looked at one by one, so that the others stay. `isNone` says what stands
 * under the name of a credential without being one.
 */
export function hideInMessage(text: string, isNone?: (value: string) => boolean): string {
  const known = redactSecretsFromText(text);
  // Whole, so that no part of the address or the name around a credential is left for the cut (`cleanAndCut`).
  const hide = (part: string): string => hideSecretsInValue(part, undefined, true, false, isNone) as string;
  const isSecret = (part: string): boolean => hide(part) === SECRET_REDACTION_SENTINEL;
  const hidden = hide(known);
  if (hidden !== SECRET_REDACTION_SENTINEL) return hidden;
  const hideWord = (word: string): string => {
    if (!isSecret(word)) return word;
    // The Japanese sentence before an address stays, but only if the address alone is known for what it is:
    // otherwise the sentence may be the name that gives the secret away.
    const start = START_WITHOUT_SPACES.exec(word)?.[0] ?? '';
    return start && !isSecret(start) && isSecret(word.slice(start.length)) ? start + SECRET_REDACTION_SENTINEL : SECRET_REDACTION_SENTINEL;
  };
  // A word is looked at once, however often it is in the text. A credential of its own form has eight characters or more.
  const seen = new Map<string, string>();
  const once = (word: string): string => {
    const shown = seen.get(word) ?? hideWord(word);
    seen.set(word, shown);
    return shown;
  };
  return hideSecretsInValue(known.replace(/\S{8,}/g, once), undefined, true, true, isNone) as string;
}

/** The same for an error with fields. */
export const hideInError = (value: unknown, isNone?: (value: string) => boolean): unknown => {
  if (typeof value === 'string') return hideInMessage(value, isNone);
  if (Array.isArray(value)) return value.map((item) => hideInError(item, isNone));
  return isRow(value) ? hideSecretsInValue(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideInError(v, isNone)])), undefined, true, true, isNone) : value;
};
