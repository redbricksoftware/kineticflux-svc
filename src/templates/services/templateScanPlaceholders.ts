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

const PORT_RE_G = /:(?:PORT|<port>|\[port\]|\{port\}|%[ds])(?=[/\s"'`]|$)/gi;
const HOST_RE_G = new RegExp(`(?<=://)(?:${IN_BRACKETS}|%s|${YOURS}(?=[/\\s"'\`]|$))`, 'gi');
/** In a sentence it is the reader's own computer. As a value, or in code, it is the one that runs the flow. */
const LOCALHOST_RE_G = /(?<=[a-z,:]\s)https?:\/\/localhost(?::\d{1,5})?(?:\/[\w./-]*)?(?=\s|$|[.,]\s)/gi;

/** `https://[your-domain]/x`, `https://%s/x` and `https://example.com:PORT/x`: a part of the address is not known yet. */
export const withoutAddressPlaceholders = (text: string): string => text.replace(PORT_RE_G, '').replace(HOST_RE_G, UNKNOWN).replace(LOCALHOST_RE_G, ' ');

const START_OF_KEY_RE =
  /(?<![A-Za-z0-9])(?:sk-|[spr]k_(?:test|live)_|whsec_|xox[baprs]-|xapp-|gh[opusr]_|github_pat_|gl(?:pat|dt|rt|cbt)-|AKIA|ASIA|AIzaSy|ya29\.|GOCSPX-|SG\.|shp(?:at|ss|ca|pa)_|ATATT3x|lin_(?:api|oauth)_|ntn_|gsk_|hf_|npm_|dop_v1_|glsa_|xkeysib-|NRAK-|PMAK-|pplx-|eyJ)/;

/** Whether an expression stands inside something that starts like a key: the rest of the key may come from it. */
export const hasKeyWithExpression = (text: string): boolean =>
  text.includes(UNKNOWN) &&
  text.split(/[^\w.~+\0-]+/).some((part) => {
    const last = part.lastIndexOf(UNKNOWN);
    return last > 0 && START_OF_KEY_RE.test(part.slice(0, last));
  });
