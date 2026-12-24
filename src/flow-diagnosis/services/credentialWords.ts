import { isSensitiveKey, redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';

/** Named as a password: whatever its value is, it is one. */
const PASSWORD_NAMES = new Set(['password', 'passwords', 'pwd', 'pwds', 'passwd', 'passwds', 'passphrase', 'passphrases', 'passcode', 'passcodes', 'pw', 'pin', 'otp']);
/** May also name a way to sign in, a test that passed, or a number of tokens. */
const OTHER_NAMES = new Set(['pass', 'auth', 'jwt', 'jwts', 'secrets', 'tokens', 'apikeys', 'keys', 'cookie', 'cookies', 'signature', 'sig', 'sas', 'creds', 'session', 'dsn']);
/** Named by two words. */
const OTHER_ENDINGS = /(?:conn(?:ection)?[ _-]?str(?:ing)?|auth[ _-]?header)$/i;

/** The last word says what a name stands for: `basicAuth` and `smtp_pass`, but not `authType`, `bypass` or `author`. */
export const lastWord = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .at(-1) ?? '';

export type Kind = 'password' | 'other' | null;
/** All the names above have one of these in them. */
const MAY_NAME_ONE = /pass|pwd|pw|pin|otp|auth|jwt|secret|token|key|cookie|sig|sas|cred|sess|dsn|conn|bearer/i;
export function kindOf(name: string): Kind {
  if (!MAY_NAME_ONE.test(name)) return null;
  const last = lastWord(name.slice(-200));
  if (PASSWORD_NAMES.has(last)) return 'password';
  if (last === 'keys') return /api|access|private|secret|signing|encryption/i.test(name) ? 'other' : null;
  return OTHER_NAMES.has(last) || OTHER_ENDINGS.test(name.slice(-200)) || isSensitiveKey(name.slice(-200)) ? 'other' : null;
}

/** A value that names no credential: an expression, a variable, or the way to sign in. An expression can hold one as a text, but not as an index. */
const IS_REFERENCE = /^\s*(?:\{\{(?:[^{}"'`[]|\[\s*(?:"[^"{}]*"|'[^'{}]*'|\d*)\s*\])*\}\}|\$\{[^{}"'`]*\}|KF_VAR_\w+)\s*$/;
const SCHEMES = new Set(['none', 'basic', 'bearer', 'digest', 'ntlm', 'hmac', 'oauth', 'oauth1', 'oauth2', 'apikey', 'api_key', 'api-key', 'header', 'query', 'cookie', 'true', 'false', 'null', 'undefined', SECRET_REDACTION_SENTINEL.toLowerCase()]);
/** What is wrong with a credential, in its place: often the cause itself (svc-1034-01). Only words that nobody takes for a password. */
const FAULTS = new Set(
  'expired revoked refused rejected denied incorrect wrong invalid malformed mismatch missing absent empty required unauthorized unsupported unknown unavailable disabled unset inactive blocked invalid_token insufficient_scope'.split(' '),
);
/** Without the sign that ends an entry or a sentence: `authorization: none,`. */
const withoutEnd = (value: string): string => value.trim().replace(/[,;.!]$/, '');
export function isHarmless(kind: Kind, value: unknown): boolean {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return kind !== 'password';
  if (typeof value !== 'string') return false;
  const word = withoutEnd(value).toLowerCase();
  return IS_REFERENCE.test(value) || SCHEMES.has(word) || FAULTS.has(word) || (kind !== 'password' && /^\d{1,7}$/.test(word));
}

/** What a message says about a credential, in place of the credential. */
const ORDINARY = new Set(
  `a an the not no nor too very also only still now currently always never being been to of in on at by for from with without and or but if as so than that this it its your you we our
  wrong incorrect invalid valid missing absent empty blank null undefined unknown required optional mandatory weak strong short long old new same different correct ok okay right bad good
  unauthorized unsupported unavailable available stale inactive active disabled enabled unset set sent kept lost gone read used here there case-sensitive plain encoded base64 hidden
  get post put patch delete ${SECRET_REDACTION_SENTINEL.toLowerCase()}`.split(/\s+/),
);
const OF_MESSAGES = new Set('is are was were has have had server client request token credentials authentication authorization login signature key access user account service api be could must please try again sign'.split(' '));
/** `refused by the server`: only such words, and one of a fault. */
export const isAboutFault = (text: string): boolean => {
  const words = text.trim().toLowerCase().replace(/[.!]$/, '').split(/,?\s+/);
  return words.length > 1 && words.some((word) => FAULTS.has(word)) && words.every((word) => FAULTS.has(word) || ORDINARY.has(word) || OF_MESSAGES.has(word));
};
/** What a message says in place of a credential. For the hiding that knows nothing of such words. */
export const isNoCredential = (value: string): boolean => {
  const word = withoutEnd(value).toLowerCase();
  return word === 'none' || FAULTS.has(word) || isAboutFault(value);
};
export const isOrdinary = (word: string): boolean => ORDINARY.has(word.toLowerCase()) || /^[a-z]+(?:ed|ing|en|ly|able|ible)$/i.test(word);
/** Has more than small letters in it, as credentials have and words have not. */
const isMixed = (word: string): boolean => /[^a-z]/.test(word.slice(1));

/** `value` behind a name in a text, where an ordinary word can stand as well. */
export function isCredential(kind: Kind, value: string, isAssigned: boolean): boolean {
  const word = value.replace(/^["'`]|["'`]$/g, '').replace(/[.!?:]+$/, '');
  if (kind === null || word === '' || isHarmless(kind, word) || isOrdinary(word)) return false;
  return kind === 'password' || isAssigned || isMixed(word);
}

export const decoded = (text: string): string => {
  let now = text.replace(/\+/g, ' ');
  for (let i = 0; i < 2; i++) now = now.replace(/%([2-7][0-9a-f])/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return now;
};

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Part of a path that is no word and no id of a usual form, as in the address of a webhook. */
export function isOpaque(segment: string): boolean {
  if (segment.length < 20 || !/\d/.test(segment) || !/[a-z]/i.test(segment)) return false;
  if (UUID.test(segment) || /^[0-9a-f]{24}$/i.test(segment) || /[{}]/.test(segment)) return false;
  return segment.split(/[-_.~]/).some((part) => part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part));
}

export const HIDDEN = SECRET_REDACTION_SENTINEL;
const VALUE = `"[^"\\n]{0,4000}"|'[^'\\n]{0,4000}'|[^\\s,;&"'}\\])]{1,4000}`;
const ASSIGNED = new RegExp(`(?<![\\w.-])([a-z][\\w.-]{0,60})(\\\\?["']?\\s{0,3}[:=]\\s{0,3})((?:basic|bearer|digest|token)\\s{1,3})?(\\\\?["'][^"'\\n\\\\]{0,4000}|${VALUE})`, 'gi');
const SAID = /\b(password|passwd|pwd|pw|pin|otp|passphrase|passcode|secret|token|jwt|(?:api|access|private)[ _-]?key)(\s{1,3}(?:is|was|=|:)\s{1,3})(["'`]?[^\s"'`,;]{1,4000})/gi;
const FLAG = new RegExp(`(?<=^|[\\s"'\`])(--?[a-z][\\w-]{0,60})(\\s{1,3}|=)(${VALUE})`, 'gi');
const USER_FLAG = /(?<=^|\s)((?:-u|--user|--proxy-user)(?:\s{1,3}|=)["']?[^\s:"']{1,200}:)[^\s"']{1,4000}/g;
const SQL = /\b((?:password|identified\s{1,3}by(?:\s{1,3}password)?)\s{1,3}(?:=\s{0,3})?)(?:'(?:[^']|''){0,4000}'|"[^"]{0,4000}")/gi;
const PARAMETER = /([?&;])([^=&;\s"'#?]{1,200})=([^&;\s"'#]{1,4000})/g;
const PATH = /\b(https?:\/\/[^\s/?#"'<>]{1,300})(\/[^\s?#"'<>]{1,4000})/gi;

export function hideInText(text: string): string {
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
      const isAssigned = between.includes('=') || /["'`]/.test(between + value) || scheme !== undefined;
      // Containers and expressions are looked at by hideInStructure, and in JSON a number without quotes is one.
      if (/^\\?["']?\s*(?:\{\{|[{[])/.test(value) || (/["']/.test(between) && /^\d+$/.test(value) && kindOf(name) === 'other')) return whole;
      if (!isCredential(kindOf(name), value.replace(/^\\/, ''), isAssigned)) return whole;
      const quote = /^\\?["']/.exec(value)?.[0] ?? '';
      const end = quote && value.length > quote.length && value.endsWith(quote.at(-1)!) ? quote : '';
      return `${name}${between}${scheme ?? ''}${quote}${HIDDEN}${end}`;
    });
}

/** Someone may have written the credential where its name belongs. */
export function nameShown(key: string, taken: Record<string, unknown>): string {
  const short = key.length > 200 ? `${HIDDEN}` : key;
  const hidden = hideInText(redactSecretsFromText(short));
  if (hidden === key && !isOpaque(key)) return key;
  const name = isOpaque(key) ? HIDDEN : hidden;
  let shown = name;
  for (let i = 2; shown in taken; i++) shown = `${name} ${i}`;
  return shown;
}

/** The fields of a row that name something, and those that then hold its value. */
export const NAME_FIELDS = ['header', 'name', 'key', 'field', 'param', 'parameter', 'property', 'variable'];
export const VALUE_FIELDS = new Set(['val', 'value', 'values', 'content', 'data', 'default', 'text']);
/** Names whose object also says how to sign in. */
export const SETTINGS = new Set(['auth', 'session']);
