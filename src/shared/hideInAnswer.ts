import { MARKED_WITHOUT_NAME, wordsWithSecretForm } from '../assist/tools/mutation/config-secrets.js';
import { isTooLongToRead, SECRET_REDACTION_SENTINEL } from '../assist/tools/mutation/secret-pattern-detector.js';
import { credentialPlacesInRows, endOfQuoted, joined, type Place, withoutInvisible } from '../assist/tools/mutation/secrets-in-text.js';

/**
 * Credentials in what a model has written, for people (svc-1017-02).
 *
 * Such a text explains, and holds code, settings and tables that speak of passwords. So only the
 * place where a credential stands is hidden, never the text around it, and what stands behind the
 * name of one is hidden only if it looks like a value: no call, no variable, no placeholder, no word.
 * The number of a commit, a document or an order belongs to the answer. What this misses for that
 * reason is a random word that neither its form nor a name gives away.
 */
export function hideInAnswer(raw: string): string {
  if (isTooLongToRead(raw)) return SECRET_REDACTION_SENTINEL;
  const { text, placeIn } = withoutInvisible(raw);
  let shown = '';
  let from = 0;
  for (const [start, end] of joined([...keyFiles(text), ...marked(text), ...wordsWithSecretForm(text).filter(([a, b]) => !isPlaceholder(text.slice(a, b))), ...afterNames(text), ...inRows(text)])) {
    shown += raw.slice(from, placeIn(start)) + SECRET_REDACTION_SENTINEL;
    from = placeIn(end - 1) + 1;
  }
  return shown + raw.slice(from);
}

const PASSWORDS = 'pass(?:word|wort|wd|phrase|code)s?|pwd|kennwort|mot de passe|contrase(?:ñ|n)a|senha|wachtwoord|parola|has(?:ł|l)o|l(?:ö|o)senord|пароль|密码|密碼|비밀번호|(?:ş|s)ifre|パスワード|รหัสผ่าน|identified by|(?<![a-z])(?:pass|pin|otp|pw)';
const OTHERS =
  '(?:api|access|private|secret|signing|encryption|master|auth|shared|account|service|license)[ _-]?keys?|(?:bot|access|api|auth|refresh|id)?[ _-]?tokens?|(?:client|api|app|webhook|shared)?[ _-]?secrets?|(?:proxy-)?authorization|credentials?|(?:set-)?cookies?|bearer|トークン|APIキー|秘密鍵|シークレット';
/** Who has it is signed in, but a conversation has one of the same name. */
const SESSIONS = 'session[ _-]?id|(?:php|j)sess(?:ion)?id|connect\\.sid';
/** `api_key_prod`, `password2`. Any other word behind it names something else: `token_count`, `password_policy`. */
const NAME = new RegExp(`(?:(${PASSWORDS})|(${OTHERS})|(${SESSIONS}))(?:[ _-]?(?:\\d{1,3}|prod(?:uction)?|live|test|dev|staging|new|old|base|value|default))?(?![\\p{L}\\p{N}])`, 'giu');
const IS_PASSWORD = new RegExp(`^(?:${PASSWORDS})$`, 'iu');
/** Between a name and what makes a value of the rest: `Password (new)`, `Password for ann`. */
const REMARK = /(?: \([^()\n]{1,40}\)| (?:for|of|für|von) [^\s:=|]{1,40}(?: [^\s:=|]{1,40}){0,2})?/y;
const SIGN = /(?:\\{0,16}["'`]|[*_\]]){0,4}[ \t]{0,3}(=>|->|={1,3}|[:：＝]|\||[–—→-](?=[ \t])|(?:is|ist|lautet|est|は)(?=[\s"'`*]))[ \t]{0,32}(?:\*{1,3}|_{1,3}(?![\w]))?[ \t]{0,3}/iy;
const TAGS = />(?:\s{0,3}<\/?[\w:-]{1,40}>){0,3}\s{0,3}|(?:\s{0,3}<\/?[\w:-]{1,40}>){1,3}\s{0,3}/y;
/** The next line, also the first one of a block of code. */
const NEXT_LINE = /[ \t]{0,20}\r?\n(?:[ \t]{0,20}\r?\n)?(?:[ \t]{0,20}```\w{0,20}\r?\n)?[ \t]{0,20}(?=[^\s`'"]{1,200}[ \t]{0,20}(?:\r?\n|$))/y;
const BLANK = /[ \t]{1,3}/y;
const SCHEME = /(?:bearer|basic|token|digest|api-?key)[ \t]{1,3}/iy;
const OPENING = /\\{0,16}["'`]/y;
/** Up to a blank, or to a letter of a script that is written without them. */
const BARE = /[^\s"'`\u0e00-\u0e7f\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]{1,4000}/y;
const COOKIE = /[\w.%-]{1,200}=[^\s"'`;]{4,4000}(?:;[ \t]{0,3}[^\s"'`;]{1,4000}){0,50}/y;
const BETWEEN_ITEMS = /\s{0,20},\s{0,20}/y;

const LETTER = /\p{L}/u;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VARIABLE = /\{\{[^{}]*\}\}|\$\{[^{}]*\}/g;

/** A variable, a call or an attribute of a program. */
const isCode = (value: string): boolean =>
  /^(?:\$\(|@\{|![A-Z][A-Za-z]+$|\$[A-Z_][A-Z0-9_]*$|[$@:][A-Za-z_]+$|%\(?\w*\)?[sd]?%?$|f?\{[\w.]*\}$|KF_VAR_\w+$|[\w$.!?]+[([])/.test(value) ||
  /^(?:req|request|process|os|env|config|settings|self|this|ctx|context|options|opts|data|user|body|params|props|event|input|inputs|args|credentials|creds|secrets|vault|var|local|module|import)\.[\w$.?!]+$/i.test(value) ||
  /^[A-Za-z_$][a-z_$]*(?:\.[A-Za-z_$][a-zA-Z_$]*){2,}$/.test(value);

/** What a documentation has in place of a credential. */
const isPlaceholder = (value: string): boolean =>
  /^(?:<.*>|\[.*\]|[*•x.…_#-]+)$|x{6,}|^your[-_ ]|[-_ ]here$/i.test(value) ||
  (!/\d/.test(value) &&
    /^(?:<.*|\[.*|your.*|(?:my|some|change|enter|insert|example|sample|dummy|test|a|the|new|old|db|user|admin)?[-_ ]?(?:me|it|this|pass(?:wd|word|phrase|code)?|pwd|pw|token|secret|(?:api|secret|access)?[-_ ]?key|credentials?)(?:[-_ ]?(?:me|it|this|pass(?:wd|word)?|token|secret|key))*)$/i.test(
      value,
    ));

/** What a program, a schema or a sentence says about a credential. */
const ORDINARY = new Set(
  `a an the not no none nil null undefined unknown true false yes on off and or but if as so than that this it its your is are was be in of to at by for from with without
  string text str number int integer bool boolean object array list date bytes binary varchar uuid any never void optional required mandatory unique hidden masked encrypted hashed plain redacted
  wrong incorrect invalid valid missing absent empty blank weak strong short long old new same different correct ok good bad high low medium expired revoked rotated active inactive disabled enabled unset set
  basic bearer digest ntlm hmac oauth jwt header headers query cookie body form field input label name type value key auth login credential credentials example sample default placeholder admin user username email
  1password include omit same-origin strict lax none next`.split(/\s+/),
);
const isWord = (value: string): boolean => ORDINARY.has(value.toLowerCase()) || IS_PASSWORD.test(value) || /^(?:トークン|シークレット)$/.test(value);
/** `sha256`, `OAuth2`, `mind.8`, `2FA`, `8-20`, a day. */
const isNumbered = (value: string): boolean =>
  /^(?:sha|md|aes|rsa|hs|rs|es|ps|bcrypt|argon|scrypt|pbkdf|oauth|base|utf|iso|(?:n?var)?char|u?int|float|string|ed|id_ed|v|ver|version|tls|ssl|http|s|k|ec|step|page|row|type|level|option|example|line|table|section|version|min|max|mind|minimum|ca)[-_.]?\d{1,5}(?:[a-z]{0,3}|[-_.][\w.-]{0,6})$/i.test(
    value,
  ) ||
  /^\p{L}{2,}\.\d{1,3}$/u.test(value) ||
  /^\d{1,4}(?:\p{L}{1,3}|days?|hours?|minutes?|months?|chars?|characters|digits|letters|bytes)$/u.test(value) ||
  /^\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?$/.test(value);
const isPlaceOnDisk = (value: string): boolean => /:\/\//.test(value) || /^(?:\.{0,2}|~)\/(?:[a-z._-]+\/)*[a-z._-]*\d{0,4}$/i.test(value) || /\.(?:pem|key|json|txt|env|ya?ml|[jt]sx?|py|crt|cfg|ini|conf)$/i.test(value);

/** Has letters with digits or signs in it, as credentials have and words have not. */
const isMixed = (word: string): boolean => LETTER.test(word) && /[\d!@#$%^&*+=?~|\\]/.test(word.replace(/[!?*]+$/, '')) && !isNumbered(word);

interface Found {
  isPassword: boolean;
  /** A PIN has digits, and a pin of a chip has a name. */
  isPin: boolean;
  isPlural: boolean;
  /** The text gives it as the value of a setting, so a single word is one too. */
  isSetting: boolean;
}

function isValue(written: string, { isPassword, isPin, isPlural, isSetting }: Found): boolean {
  const value = written.replace(VARIABLE, '').trim();
  if (value === '' || value.includes(SECRET_REDACTION_SENTINEL) || isPlaceholder(value) || isCode(value) || isPlaceOnDisk(value) || isWord(value)) return false;
  const words = value.split(/\s+/);
  if (words.length > 1) return words.some((w) => w.length >= 6 && isMixed(w.replace(/^[("']+|[.,;:!?)"']+$/g, '')));
  if (/^\d+$/.test(value)) return isPassword ? value.length >= 4 : isSetting && !isPlural && value.length >= 8;
  if (isPin) return false;
  if (isSetting) return value.length >= 3 && LETTER.test(value) && !isNumbered(value);
  return value.length >= (isPassword ? 4 : 6) && isMixed(value);
}

/** `name: value` and the like, in prose, settings, code, tables and commands. */
function afterNames(text: string): Place[] {
  const places: Place[] = [];
  let at = 0;
  const read = (form: RegExp): RegExpExecArray | null => {
    form.lastIndex = at;
    const match = form.exec(text);
    if (match) at = form.lastIndex;
    return match;
  };
  /** One value at `at`. Whether it stands in quotation marks. */
  const readValue = (found: Found, isTag: boolean, takesQuoted: boolean): boolean => {
    const quote = read(OPENING)?.[0];
    if (quote) {
      const start = at;
      const lineEnd = text.indexOf('\n', at);
      const last = lineEnd < 0 ? text.length : lineEnd;
      const next = endOfQuoted(text, at, quote);
      const end = Math.min(next, last);
      // Without its end it is the last thing in a text that was broken off, or it was the end of another one.
      const isClosed = next < last;
      if (end === start || (!isClosed && last < text.length)) return false;
      read(SCHEME);
      const from = Math.min(at, end);
      if (isValue(text.slice(from, end), { ...found, isSetting: found.isSetting || takesQuoted })) places.push([from, end]);
      at = Math.min(text.length, end + quote.length);
      return true;
    }
    const start = at;
    let value = read(BARE)?.[0] ?? '';
    const cut = value.search(isTag ? /</ : /[,;&](?=[\w-]{1,60}[=:])|<\/|\|/);
    if (cut >= 0) value = value.slice(0, cut);
    value = trimmed(value);
    at = start + value.length;
    if (value && isValue(value, found)) places.push([start, at]);
    return false;
  };

  NAME.lastIndex = 0;
  for (let m = NAME.exec(text); m; m = NAME.exec(text)) {
    const [name, password, other, session] = m;
    at = m.index + name.length;
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    // `nextPageToken` is a place in a list, `bypass` a word of its own.
    if (other && /token/i.test(other) && /(?:page|next|prev|previous|sync|continuation|cursor|csrf|per|max|min|idempotency)[ _-]?$/i.test(before)) continue;
    const whole = /[\w-]*$/.exec(before)![0] + name;
    const isConstant = /^[A-Z][A-Z0-9_]*$/.test(whole);
    const isFlag = whole.startsWith('--');
    const inQuotes = /["'`]$/.test(before.slice(0, before.length - (whole.length - name.length)));
    const found: Found = {
      isPassword: password !== undefined && !/^pass$/i.test(name),
      isPin: /^(?:pin|otp)/i.test(name),
      isPlural: /s$/i.test(name),
      isSetting: inQuotes || isFlag || /^identified by$/i.test(name),
    };

    const nameEnd = at;
    const isTag = /<[\w:-]{0,40}$/.test(before) || text.startsWith('</', nameEnd);
    let sign: string | undefined;
    if (isTag) {
      if (!read(TAGS)) continue;
      found.isSetting = !/^<\//.test(text.slice(nameEnd, nameEnd + 2));
    } else {
      read(REMARK);
      let match = read(SIGN);
      if (!match) {
        at = nameEnd;
        match = read(SIGN);
      }
      sign = match?.[1]?.toLowerCase();
      // `--password x`, `password 'x'`
      if (!sign && !(read(BLANK) && (isFlag || /["'`]/.test(text.charAt(at))))) continue;
      if (sign === ':' || sign === '：') read(NEXT_LINE);
    }
    const isAssigned = sign === '=' && at === nameEnd + 1;
    if (isAssigned && (/[?&]$/.test(before) || /^[^\s&"'`]{1,200}&/.test(text.slice(at, at + 201)))) found.isSetting ||= found.isPassword;
    if (isConstant && (sign === '=' || sign === ':')) found.isSetting = true;
    if (session) {
      const [, value] = /^["'`]?([\w+/=~.-]{16,200})/.exec(text.slice(at, at + 201)) ?? [];
      if (value && !UUID.test(value) && isMixed(value)) places.push([text.indexOf(value, at), text.indexOf(value, at) + value.length]);
      continue;
    }
    if (other && /cookies?$/i.test(other)) {
      read(OPENING);
      const start = at;
      const value = read(COOKIE)?.[0];
      if (value && !isPlaceholder(value.slice(value.indexOf('=') + 1)) && value.replace(VARIABLE, '') === value) places.push([start, at]);
      continue;
    }
    // The identifier of a stored connection opens nothing.
    if (/credentials?$/i.test(name) && UUID.test(text.slice(at, at + 38).replace(/^["'`]|["'`].*$|\s.*$/gs, ''))) continue;
    const takesQuoted = sign !== undefined && /[:=]/.test(sign);
    if (text[at] === '[' && takesQuoted) {
      at++;
      read(/\s{0,20}/y);
      while (readValue(found, false, true) && read(BETWEEN_ITEMS));
    } else {
      read(SCHEME);
      readValue(found, isTag, takesQuoted);
    }
    NAME.lastIndex = Math.max(nameEnd, places.at(-1)?.[1] ?? 0);
  }
  return places;
}

const OPENS: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };

/** Without the end of a sentence, and without a bracket that was opened before the value. */
function trimmed(value: string): string {
  let end = value.length;
  const isOpenIn = (closes: string): boolean => value.slice(0, end).split(OPENS[closes]).length >= value.slice(0, end).split(closes).length;
  // More than a few of them are no end of a sentence.
  for (const last = Math.max(0, end - 20); end > last && '.,;:!?)]}>*_|\\'.includes(value.charAt(end - 1)); end--) if (value.charAt(end - 1) in OPENS && isOpenIn(value.charAt(end - 1))) break;
  return value.slice(0, end);
}

const BEGINNING_OF_KEY = /-----BEGIN (?:[A-Z]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
const LINES_OF_KEY = /(?:(?:\\[nr]|[\s>])*(?:[A-Za-z][A-Za-z-]{1,30}: [^\n\\]{1,200}|[A-Za-z0-9+/=]{16,}))+(?:(?:\\[nr]|[\s>])*[A-Za-z0-9+/=]{1,64}(?=(?:\\[nr]|[\s>])*(?:-----END|$)))?(?:(?:\\[nr]|[\s>])*-----END [A-Z ]{1,60}-----)?/y;

/** A private key, not the mention of its first line. */
function keyFiles(text: string): Place[] {
  return [...text.matchAll(BEGINNING_OF_KEY)].flatMap(({ index, 0: line }): Place[] => {
    LINES_OF_KEY.lastIndex = index + line.length;
    const lines = LINES_OF_KEY.exec(text)?.[0];
    return lines ? [[index, index + line.length + lines.length]] : [];
  });
}

/** What the text beside it marks as a credential, also without a name. */
const marked = (text: string): Place[] =>
  MARKED_WITHOUT_NAME.flatMap(([form, holds]) =>
    [...text.matchAll(form)].flatMap((m): Place[] => {
      const value = m[1] ?? m[0];
      const start = m.index + m[0].lastIndexOf(value);
      const written = value.replace(VARIABLE, '');
      return written === '' || isPlaceholder(written) || isCode(value) || (holds && !holds(value)) ? [] : [[start, start + value.length]];
    }),
  );

/** `{ name: 'X-Api-Key', value: '…' }`, and the password in `curl -u ann:…`. */
const inRows = (text: string): Place[] =>
  credentialPlacesInRows(
    text,
    (name) => new RegExp(`(?:${NAME.source})$`, 'iu').test(name.trim()),
    (value, name) => isValue(value, { isPassword: true, isPin: false, isPlural: false, isSetting: name !== undefined || !isPlaceholder(value) }),
  );
