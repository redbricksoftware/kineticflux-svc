import { hideSecretsInValue } from '../assist/tools/mutation/config-secrets.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../assist/tools/mutation/secret-pattern-detector.js';

export const isRow = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value) as null);

/**
 * The message of an error, of a vendor or of a log stays readable, without the credentials in it. The
 * words that no name gives away are looked at one by one, so that the others stay.
 */
export function hideInMessage(text: string): string {
  const hide = (part: string): string => hideSecretsInValue(part, undefined, true) as string;
  const known = redactSecretsFromText(text);
  const hidden = hide(known);
  if (hidden !== SECRET_REDACTION_SENTINEL) return hidden;
  // A word is looked at once, however often it is in the text. A credential of its own form has eight characters or more.
  const seen = new Map<string, string>();
  const word = (text: string): string => {
    const shown = seen.get(text) ?? (hide(text) === SECRET_REDACTION_SENTINEL ? SECRET_REDACTION_SENTINEL : text);
    seen.set(text, shown);
    return shown;
  };
  return hide(known.replace(/\S{8,}/g, word));
}

/** The same for an error with fields. */
export const hideInError = (value: unknown): unknown => {
  if (typeof value === 'string') return hideInMessage(value);
  if (Array.isArray(value)) return value.map(hideInError);
  return isRow(value) ? hideSecretsInValue(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideInError(v)])), undefined, true) : value;
};
