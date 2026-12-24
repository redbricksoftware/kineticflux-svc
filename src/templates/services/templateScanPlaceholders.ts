/**
 * What documentation and examples write in place of a value. A template that holds only
 * these is clean (svc-1021-03). They are made of the words below alone, so none can hide a secret.
 */

/** Stands for an expression whose value is not known here. No text that Postgres stores holds it. */
export const UNKNOWN = '\0';

const WORD = '(?:your|my|the|here|api|app|access|auth|bearer|client|refresh|jwt|secret|token|key|apikey|password|value|name|id|user|username|email|account|org|company|tenant|workspace|region|site|server|instance|sub|subdomain|domain|host|hostname|url)';
const IN_BRACKETS = `(?:<${WORD}(?:[ _-]${WORD}){0,5}>|\\[${WORD}(?:[ _-]${WORD}){0,5}\\]|\\{${WORD}(?:[ _-]${WORD}){0,5}\\})`;
const YOURS = `your(?:[_-]${WORD}){1,5}`;

/** Only a whole word: next to anything else it could be a part of a secret. */
const VALUE_RE_G = new RegExp(`(?<=^|[\\s"'\`=:(])(?:${IN_BRACKETS}(?::${IN_BRACKETS})?|${YOURS}|user(?:name)?:pass(?:word)?)(?=$|[\\s"'\`,;)}\\\\])|(?<=["'])string(?=\\\\?["'])`, 'gi');

/** `Bearer <token>`, `YOUR_API_KEY`, `"token":"string"` and `user:pass` stand for no secret. */
export const withoutValuePlaceholders = (text: string): string => text.replace(VALUE_RE_G, ' ');

/** `"name":"value"` in JSON says itself what it is. */
const NAMED_VALUE_RE_G = /"[^"\n]{1,100}"\s*:\s*(?:"[^"\n]*"|[\w.-]+)/g;
const SHORTEST_SECRET = 8;

/** `YOUR_API_KEY`, `user:pass`, and `<value>` or `"string"` behind the name of a secret. Not `<name>` in a letter (svc-1024-04). */
const FOR_SECRET_RE = /key|token|secret|pass|auth|bearer|jwt/i;
const NAME_OF_SECRET_RE = /(?:key|token|secret|password|authorization|bearer)["']?\s?[:=]?\s?["']?$/i;
/** An id, a date or a time: they stand beside many placeholders and are no key. */
const ID_OR_TIME_RE = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:\d{4}-\d\d-\d\d)?T?(?:\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?)?(?:Z|[+-]\d\d:?\d\d)?)[.:]?$/i;

/** An order number, a version, a model or a host: words and numbers with a mark between them. In a key they are mixed (svc-1024-04). */
const PART = String.raw`(?:v?\d{1,8}|[A-Z]?[a-z]{1,14}|[A-Z]{1,5}|\d?[a-z]\d?)`;
const MADE_OF_WORDS_RE = new RegExp(`^${PART}(?:[-._/]${PART})+[.:]?$`);
const isOrdinary = (word: string): boolean => ID_OR_TIME_RE.test(word) || MADE_OF_WORDS_RE.test(word);

/**
 * The words that share a line with a placeholder for a secret and come after it. In `api_key = "YOUR_API_KEY" # Zx9k…`
 * the key itself follows, and nothing there says any more that it is one (svc-1024-02).
 */
export function wordsAfterPlaceholders(text: string): string[] {
  const words = text.split('\n').flatMap((line) => {
    const first = [...line.matchAll(VALUE_RE_G)].find((found) => FOR_SECRET_RE.test(found[0]) || NAME_OF_SECRET_RE.test(line.slice(Math.max(0, found.index - 40), found.index)));
    if (!first) return [];
    const rest = withoutValuePlaceholders(line.slice(first.index)).replace(NAMED_VALUE_RE_G, ' ');
    return rest.split(/[\s"'`,;()[\]{}<>]+/).filter((word) => word.length >= SHORTEST_SECRET && !/^https?:/i.test(word) && !isOrdinary(word)); // an address has rules of its own
  });
  return [...new Set(words)];
}

const PORT_RE_G = /:(?:PORT|<port>|\[port\]|\{port\}|%[ds])(?=[/\s"'`]|$)/gi;
const HOST_RE_G = new RegExp(`(?<=://)(?:${IN_BRACKETS}|%s|${YOURS}(?=[/\\s"'\`]|$))`, 'gi');
/** In a text that only people read it is their own computer. Anywhere else it can be the one that runs the flow (svc-1024-01). */
const LOCALHOST_RE_G = /(?<=[a-z,:]\s)https?:\/\/localhost(?::\d{1,5})?(?:\/[\w./-]*)?(?=\s|$|[.,]\s)/gi;

/** `https://[your-domain]/x`, `https://%s/x` and `https://example.com:PORT/x`: a part of the address is not known yet. */
export function withoutAddressPlaceholders(text: string, isForPeople: boolean): string {
  const known = text.replace(PORT_RE_G, '').replace(HOST_RE_G, UNKNOWN);
  return isForPeople ? known.replace(LOCALHOST_RE_G, ' ') : known;
}

const START_OF_KEY_RE =
  /(?<![A-Za-z0-9])(?:sk-|[spr]k_(?:test|live)_|whsec_|xox[baprs]-|xapp-|gh[opusr]_|github_pat_|gl(?:pat|dt|rt|cbt)-|AKIA|ASIA|AIzaSy|ya29\.|GOCSPX-|SG\.|shp(?:at|ss|ca|pa)_|ATATT3x|lin_(?:api|oauth)_|ntn_|gsk_|hf_|npm_|dop_v1_|glsa_|xkeysib-|NRAK-|PMAK-|pplx-|eyJ)/;

/** Whether an expression stands inside something that starts like a key: the rest of the key may come from it. */
export const hasKeyWithExpression = (text: string): boolean =>
  text.includes(UNKNOWN) &&
  text.split(/[^\w.~+\0-]+/).some((part) => {
    const last = part.lastIndexOf(UNKNOWN);
    return last > 0 && START_OF_KEY_RE.test(part.slice(0, last));
  });
