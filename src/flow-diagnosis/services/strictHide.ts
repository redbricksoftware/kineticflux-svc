import { isSensitiveKey, redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { isRow } from '../../shared/hideInError.js';

/**
 * Hides what `hideInError` leaves to a reader who may see the flow anyway, but what a model provider must
 * not get (svc-051-02): credentials under rarer names, in pairs and rows, in prose, on command lines, in SQL,
 * and in the path of an address. What is hidden too much costs a diagnosis a detail, never more.
 *
 * Long texts are cut first. The filters need time for each character, and nobody sends the model more than
 * that anyway. Never inside a word: half a credential would not be recognised.
 */
const MAX_TEXT = 12_000;
/** Of all that one hider is given. */
const MAX_TOTAL = 300_000;
const MAX_DEPTH = 32;

/** Named as a password: whatever its value is, it is one. */
const PASSWORD_NAMES = new Set(['password', 'passwords', 'pwd', 'pwds', 'passwd', 'passwds', 'passphrase', 'passphrases', 'passcode', 'passcodes']);
/** May also name a way to sign in, a test that passed, or a number of tokens. */
const OTHER_NAMES = new Set(['pass', 'auth', 'jwt', 'jwts', 'secrets', 'tokens', 'apikeys', 'keys', 'cookie', 'cookies', 'signature', 'sig']);

/** The last word says what a name stands for: `basicAuth` and `smtp_pass`, but not `authType`, `bypass` or `author`. */
const lastWord = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .at(-1) ?? '';

type Kind = 'password' | 'other' | null;
function kindOf(name: string): Kind {
  const last = lastWord(name.slice(-200));
  if (PASSWORD_NAMES.has(last)) return 'password';
  if (last === 'keys') return /api|access|private|secret|signing|encryption/i.test(name) ? 'other' : null;
  return OTHER_NAMES.has(last) || isSensitiveKey(name.slice(-200)) ? 'other' : null;
}

/** A value that names no credential: an expression, a variable, or the way to sign in. */
const IS_REFERENCE = /^\s*(?:\{\{[^{}]*\}\}|\$\{[^{}]*\}|KF_VAR_\w+)\s*$/;
const SCHEMES = new Set(['none', 'basic', 'bearer', 'digest', 'ntlm', 'hmac', 'oauth', 'oauth1', 'oauth2', 'apikey', 'api_key', 'api-key', 'header', 'query', 'cookie', 'true', 'false', 'null', 'undefined', SECRET_REDACTION_SENTINEL.toLowerCase()]);
function isHarmless(kind: Kind, value: unknown): boolean {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return kind !== 'password';
  return typeof value === 'string' && (IS_REFERENCE.test(value) || SCHEMES.has(value.trim().toLowerCase()) || (kind !== 'password' && /^\d{1,7}$/.test(value)));
}

/** What a message says about a credential, in place of the credential. */
const ORDINARY = new Set(
  `a an the not no nor too very also only still now currently always never being been to of in on at by for from with without and or but if as so than that this it its your you we our
  wrong incorrect invalid valid missing absent empty blank null undefined unknown required optional mandatory weak strong short long old new same different correct ok okay right bad good
  unauthorized unsupported unavailable available stale inactive active disabled enabled unset set sent kept lost gone read used here there case-sensitive plain encoded base64 hidden ${SECRET_REDACTION_SENTINEL.toLowerCase()}`.split(/\s+/),
);
const isOrdinary = (word: string): boolean => ORDINARY.has(word.toLowerCase()) || /^[a-z]+(?:ed|ing|en|ly|able|ible)$/i.test(word);
/** Has more than small letters in it, as credentials have and words have not. */
const isMixed = (word: string): boolean => /[^a-z]/.test(word.slice(1));

/** `value` behind a name in a text, where an ordinary word can stand as well. */
function isCredential(kind: Kind, value: string, isAssigned: boolean): boolean {
  const word = value.replace(/^["'`]|["'`]$/g, '').replace(/[.!?:]+$/, '');
  if (kind === null || word === '' || isHarmless(kind, word) || isOrdinary(word)) return false;
  return kind === 'password' || isAssigned || isMixed(word);
}

const decoded = (text: string): string => {
  let now = text.replace(/\+/g, ' ');
  for (let i = 0; i < 2; i++) now = now.replace(/%([2-7][0-9a-f])/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return now;
};

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Part of a path that is no word and no id of a usual form, as in the address of a webhook. */
function isOpaque(segment: string): boolean {
  if (segment.length < 20 || !/\d/.test(segment) || !/[a-z]/i.test(segment)) return false;
  if (UUID.test(segment) || /^[0-9a-f]{24}$/i.test(segment) || /[{}]/.test(segment)) return false;
  return segment.split(/[-_.~]/).some((part) => part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part));
}

const HIDDEN = SECRET_REDACTION_SENTINEL;
const VALUE = `"[^"\\n]{0,4000}"|'[^'\\n]{0,4000}'|[^\\s,;&"'}\\])]{1,4000}`;
const ASSIGNED = new RegExp(`(?<![\\w.-])([a-z][\\w.-]{0,60})(\\\\?["']?\\s{0,3}[:=]\\s{0,3})((?:basic|bearer|digest|token)\\s{1,3})?(\\\\?["'][^"'\\n\\\\]{0,4000}|${VALUE})`, 'gi');
const SAID = /\b(password|passwd|pwd|passphrase|passcode|secret|token|jwt|(?:api|access|private)[ _-]?key)(\s{1,3}(?:is|was|=|:)\s{1,3})(["'`]?[^\s"'`,;]{1,4000})/gi;
const FLAG = new RegExp(`(?<=^|[\\s"'\`])(--?[a-z][\\w-]{0,60})(\\s{1,3}|=)(${VALUE})`, 'gi');
const USER_FLAG = /(?<=^|\s)((?:-u|--user|--proxy-user)(?:\s{1,3}|=)["']?[^\s:"']{1,200}:)[^\s"']{1,4000}/g;
const SQL = /\b((?:password|identified\s{1,3}by(?:\s{1,3}password)?)\s{1,3}(?:=\s{0,3})?)(?:'(?:[^']|''){0,4000}'|"[^"]{0,4000}")/gi;
const PARAMETER = /([?&;])([^=&;\s"'#?]{1,200})=([^&;\s"'#]{1,4000})/g;
const PATH = /\b(https?:\/\/[^\s/?#"'<>]{1,300})(\/[^\s?#"'<>]{1,4000})/gi;

function hideInText(text: string): string {
  return text
    .replace(PATH, (_, host: string, path: string) => host + path.replace(/[^/]+/g, (segment) => (isOpaque(decoded(segment)) ? HIDDEN : segment)))
    .replace(PARAMETER, (whole, sign: string, name: string, value: string) => {
      const plain = decoded(name);
      const kind = lastWord(plain) === 'code' && value.length >= 6 && !/^\d+$/.test(value) ? 'password' : kindOf(plain);
      return kind === null || isHarmless(kind, value) ? whole : `${sign}${name}=${HIDDEN}`;
    })
    .replace(SQL, (_, start: string) => `${start}'${HIDDEN}'`)
    .replace(USER_FLAG, (_, start: string) => start + HIDDEN)
    .replace(FLAG, (whole, flag: string, between: string, value: string) => {
      const kind = kindOf(flag);
      return kind === null || value.startsWith('-') || isHarmless(kind, value) ? whole : `${flag}${between}${HIDDEN}`;
    })
    .replace(SAID, (whole, name: string, between: string, value: string) => (isCredential(kindOf(name), value, false) ? `${name}${between}${HIDDEN}` : whole))
    .replace(ASSIGNED, (whole, name: string, between: string, scheme: string | undefined, value: string) => {
      // `token: expired` and `auth: connection refused` are sentences; `token=abc` and `"token":"abc"` are not.
      const isAssigned = between.includes('=') || /["']/.test(between + value) || scheme !== undefined;
      if (!isCredential(kindOf(name), value.replace(/^\\/, ''), isAssigned)) return whole;
      const quote = /^\\?["']/.exec(value)?.[0] ?? '';
      const end = quote && value.length > quote.length && value.endsWith(quote.at(-1)!) ? quote : '';
      return `${name}${between}${scheme ?? ''}${quote}${HIDDEN}${end}`;
    });
}

const NAME_FIELDS = ['header', 'name', 'key', 'field', 'param', 'parameter', 'property', 'variable'];
const VALUE_FIELDS = new Set(['val', 'value', 'values', 'content', 'data', 'default', 'text']);

const leftOut = (n: number): string => `… (${n} characters left out)`;

/** At a blank, and if there is none, before the text. */
function shortened(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = max > 0 && /\s/.test(text[max]) ? text.slice(0, max) : text.slice(0, max).replace(/\S+$/, '');
  return start + leftOut(text.length - start.length);
}

class Pass {
  constructor(private left: number) {}

  get charactersLeft(): number {
    return Math.max(0, this.left);
  }

  walk(value: unknown, depth = 0): unknown {
    this.left -= 8;
    if (typeof value === 'string') return this.text(value, depth);
    if (value === null || typeof value !== 'object') return value;
    if (depth > MAX_DEPTH || this.left <= 0) return Array.isArray(value) ? ['… (left out)'] : { '…': 'left out' };
    if (Array.isArray(value)) return this.list(value, depth);
    return isRow(value) ? this.row(value, depth) : value;
  }

  private text(text: string, depth: number): string {
    const json = depth < MAX_DEPTH && text.length <= MAX_TEXT && /^\s*[{[]/.test(text) ? parsed(text) : undefined;
    if (json !== undefined) {
      const hidden = JSON.stringify(this.walk(json, depth + 1));
      return hidden === JSON.stringify(json) ? text : hidden;
    }
    const short = shortened(text, Math.min(MAX_TEXT, Math.max(0, this.left)));
    this.left -= short.length;
    return hideInText(short);
  }

  /** Also `[name, value]`, a flat list of headers, and the arguments of a command. */
  private list(items: unknown[], depth: number): unknown[] {
    const isPairs = items.length % 2 === 0 && items.every((item, i) => i % 2 === 1 || (typeof item === 'string' && /^[\w-]{1,100}$/.test(item)));
    const out: unknown[] = [];
    for (const [i, item] of items.entries()) {
      if (this.left <= 0) {
        out.push(`… (${items.length - i} more)`);
        break;
      }
      const before: unknown = i > 0 ? items[i - 1] : undefined;
      const named = typeof before === 'string' && ((isPairs && i % 2 === 1) || /^--?[a-z][\w-]*$/i.test(before)) ? kindOf(before) : null;
      out.push(named && !isHarmless(named, item) && !(typeof item === 'string' && item.startsWith('-')) ? HIDDEN : this.walk(item, depth + 1));
    }
    return out;
  }

  private row(row: Record<string, unknown>, depth: number): Record<string, unknown> {
    const named = NAME_FIELDS.map((field) => Object.entries(row).find(([k]) => k.toLowerCase() === field)?.[1])
      .map((name) => (typeof name === 'string' ? kindOf(name) : null))
      .find((kind) => kind !== null);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (this.left <= 0) {
        out['…'] = 'left out';
        break;
      }
      this.left -= key.length;
      const kind = kindOf(key);
      const isAuth = lastWord(key) === 'auth' && typeof value === 'object';
      // Not even the name: it would say that there was one.
      if (kind && !isAuth && !isHarmless(kind, value)) continue;
      const shown = nameShown(key, out);
      if (named && VALUE_FIELDS.has(key.toLowerCase()) && !isHarmless(named, value)) out[shown] = HIDDEN;
      else out[shown] = isAuth ? withoutTexts(value) : this.walk(value, depth + 1);
    }
    return out;
  }
}

/** `{ type: 'basic', user, value }`: of what is in there, only the way to sign in is of use. */
function withoutTexts(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return isHarmless('other', value) ? value : HIDDEN;
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return HIDDEN;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => withoutTexts(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 50)
      .filter(([key]) => !kindOf(key))
      .map(([key, item]) => [nameShown(key, {}), withoutTexts(item, depth + 1)]),
  );
}

/** Someone may have written the credential where its name belongs. */
function nameShown(key: string, taken: Record<string, unknown>): string {
  const short = key.length > 200 ? `${HIDDEN}` : key;
  const hidden = hideInText(redactSecretsFromText(short));
  if (hidden === key && !isOpaque(key)) return key;
  const name = isOpaque(key) ? HIDDEN : hidden;
  let shown = name;
  for (let i = 2; shown in taken; i++) shown = `${name} ${i}`;
  return shown;
}

function parsed(text: string): object | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Makes a value fit for a model provider: without credentials, and of at most `max` characters, as long as the total lasts. */
export function hiderForModel(): { hide: <T>(value: T, max?: number) => T; isSpent: () => boolean } {
  let left = MAX_TOTAL;
  const hide = <T>(value: T, max = MAX_TOTAL): T => {
    const pass = new Pass(Math.min(max, left));
    const before = pass.charactersLeft;
    const hidden = pass.walk(value) as T;
    left -= before - pass.charactersLeft;
    return hidden;
  };
  return { hide, isSpent: () => left <= 0 };
}

/** How many characters a text says it has lacked since then, and the text without that note. */
export function withoutNote(text: string): [text: string, leftOut: number] {
  const note = /… \((\d{1,12}) characters left out\)$/.exec(text);
  return note ? [text.slice(0, note.index), Number(note[1])] : [text, 0];
}
