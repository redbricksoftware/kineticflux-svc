import { isMadeOfWords, isSession, MARKED_WITHOUT_NAME, wordsWithSecretForm } from '../assist/tools/mutation/config-secrets.js';
import { isTooLongToRead, secretKind, SECRET_REDACTION_SENTINEL, splitTrailing } from '../assist/tools/mutation/secret-pattern-detector.js';
import { credentialPlacesInRows, endOfQuoted, joined, type Place, withoutInvisible } from '../assist/tools/mutation/secrets-in-text.js';

/**
 * Credentials in what a model has written, for people (svc-1017-02).
 *
 * Such a text explains, and holds code, settings and tables that speak of passwords. So only the
 * place where a credential stands is hidden, never the text around it, and what stands behind the
 * name of one is hidden only if it looks like a value: no call, no variable, no placeholder, no word.
 * The number of a commit, a document or an order belongs to the answer.
 *
 * So this rule is not complete. It leaves:
 * - a random word that neither its form nor a name gives away, if it has less than 32 characters or no word for a
 *   credential stands near it (see `besideWords`). Near one, a long name in a program or a path can be taken for a credential;
 * - behind a name in a sentence ("Password: …", "the password is …") a value without a digit or a sign that
 *   reads like a word, such as "swordfish". Of generated passwords of 12 letters and digits about 1% stay
 *   visible there, of 12 letters 8%, and with all signs of the keyboard 20%, or their last part, because
 *   brackets, commas and quotation marks also end a value. In JSON and in quotation marks it is none of 40,000;
 * - several words as one password ("correct horse battery staple") outside quotation marks, or if one of them is a
 *   word of a message, such as "the" or "must";
 * - the usual words ("admin", "secret", "changeme") and what looks like a placeholder, a template or a call;
 * - what stands deeper in JSON or YAML than one list below the name (`"password": {"value": …}`, a list in YAML);
 * - in quotation marks, what could be the name of a file ("hunter2.json") or ends like a placeholder ("… here");
 * - short values in a column of a table whose heading names a credential, and names in other languages than those below.
 */
export function hideInAnswer(raw: string): string {
  if (isTooLongToRead(raw)) return SECRET_REDACTION_SENTINEL;
  const { text, placeIn } = withoutInvisible(raw);
  let shown = '';
  let from = 0;
  for (const [start, end] of joined([...keyFiles(text), ...marked(text), ...wordsWithSecretForm(text).filter(([a, b]) => !isPlaceholder(text.slice(a, b))), ...afterNames(text), ...besideWords(text), ...inRows(text)])) {
    shown += raw.slice(from, placeIn(start)) + SECRET_REDACTION_SENTINEL;
    from = placeIn(end - 1) + 1;
  }
  return shown + raw.slice(from);
}

const PASSWORDS =
  'pass(?:word|wort|wd|phrase|code)s?|pwd|kennwort|mot de passe|contrase(?:ñ|n)a|senha|wachtwoord|parola|has(?:ł|l)o|l(?:ö|o)senord|пароль|密码|密碼|비밀번호|(?:ş|s)ifre|パスワード|รหัสผ่าน|identified by|(?<![a-z])(?:pass|pin|otp|pw)|(?<![a-z])(?:db|mysql|pg|smtp|ftp|root|admin)pass';
const OTHERS =
  '(?:api|access|private|secret|signing|encryption|master|auth|shared|account|service|license|subscription|functions?)[ _-]?keys?|(?:bot|access|api|auth|refresh|id)?[ _-]?tokens?|(?:client|api|app|webhook|shared)?[ _-]?secrets?|(?:proxy-)?authorization|credentials?|(?:set-)?cookies?|bearer|トークン|APIキー|秘密鍵|シークレット';
/** Who has it is signed in, but a conversation has one of the same name. `.AspNetCore.Session` ends with one. */
const SESSIONS = 'session[ _-]?id|(?:php|j|asp)sess(?:ion)?id|connect\\.sid|koa\\.sess(?:\\.sig)?|laravel_session|(?<![\\p{L}\\p{N}_-])(?:sid|session)';
/** `api_key_prod`, `password2`. Any other word behind it names something else: `token_count`, `password_policy`. */
const NAME = new RegExp(`(?:(${PASSWORDS})|(${OTHERS})|(${SESSIONS}))(?:[ _-]?(?:\\d{1,3}|prod(?:uction)?|live|test|dev|staging|new|old|base|value|default|confirmation))?(?![\\p{L}\\p{N}])`, 'giu');
const IS_PASSWORD = new RegExp(`^(?:${PASSWORDS})$`, 'iu');
/** One of several words, or several words itself: `mot de passe`. */
const PASSWORD_WITHIN = new RegExp(`(?:^| )(?:${PASSWORDS})(?![\\p{L}\\p{N}])`, 'iu');
/** Between a name and what makes a value of the rest: `Password (new)`, `Password for ann`. */
const REMARK = /(?: (?:is|ist|lautet)(?=:)| \([^()\n]{1,40}\)| (?:for|of|für|von) [^\s:=|]{1,40}(?: [^\s:=|]{1,40}){0,2})?/y;
const SIGN = /(?:\\{0,16}["'`]|[*_\]]){0,4}[ \t]{0,3}(=>|->|={1,3}|:=|[:：＝]|\||[–—→-](?=[ \t])|(?:is|ist|lautet|est|は)(?=[\s"'`*]))[ \t]{0,32}(?:\*{1,3}|_{1,3}(?![\w]))?[ \t]{0,3}/iy;
/** `password: string = `, `password: Optional[str] = `, in Go `password string = `, and in C `password[] = `. */
const TYPE =
  /\[\d{0,4}\][ \t]{0,3}(?==(?![=>]))|[?!]?(?:[ \t]{0,3}:[ \t]{0,3}|[ \t]{1,3})(?:string|&?str|secretstr|secretstring|any|final|(?:optional|final)\[str\])\??(?:[ \t]{0,3}\|[ \t]{0,3}(?:string|str|null|none|undefined)){0,2}[ \t]{0,3}(?==(?![=>]))/iy;
/** The value to take when the setting is missing: `os.getenv("DB_PASSWORD", "…")`. */
const DEFAULT_VALUE = /["'][ \t]{0,3},[ \t]{0,3}(?=["'])/y;
/** What stands around a value or in front of it, and is not one: `SecretStr("…")`, `Field(default="…")`, `process.env.DB_PASS || "…"`. */
const WRAPPER = /(?:SecretStr|Secret|Field|String)\([ \t]{0,3}(?:(?:default|value)[ \t]{0,3}=[ \t]{0,3})?(?=["'])|(?:process|import\.meta)\.env\.\w{1,80}[ \t]{0,3}(?:\|\||\?\?)[ \t]{0,3}(?=["'`])/y;
/** The argument of a method that sets it: `.password("…")`. */
const ARGUMENT = /\((?=["'][^"'\n]{1,200}["']\))/y;
const TAGS = />(?:\s{0,3}<\/?[\w:-]{1,40}>){0,3}\s{0,3}|(?:\s{0,3}<\/?[\w:-]{1,40}>){1,3}\s{0,3}/y;
/** The next line, also the first one of a block of code. */
const NEXT_LINE = /[ \t]{0,20}\r?\n(?:[ \t]{0,20}\r?\n)?(?:[ \t]{0,20}```\w{0,20}\r?\n)?[ \t]{0,20}(?=[^\s`'"]{1,200}[ \t]{0,20}(?:\r?\n|$))/y;
/** YAML: the text begins on the next line. */
const BLOCK_TEXT = /[|>][-+]?(?=[ \t]{0,20}\r?\n)/y;
const BLANK = /[ \t]{1,3}/y;
const SCHEME = /(?:bearer|basic|token|digest|api-?key)[ \t]{1,3}/iy;
const OPENING = /\\{0,16}["'`]/y;
/** Up to a blank, or to a letter of a script that is written without them. A quotation mark in the middle belongs to it: `kXq"9z`, not `input("`. */
const BARE = /(?:[^\s"'`\u0e00-\u0e7f\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]|(?<=[^\s"'`([{=,:+]{3})["'`](?=[^\s"'`,;:.)\]}<>|&\\])){1,4000}/y;
/** What is left of a value that is longer than these forms read. */
const LONGEST = 4_000;
const REST = /[^\s"'`<]+/y;
const REST_OF_COOKIE = /[^\s"'`;]*(?:;[ \t]{0,3}[^\s"'`;]+)*/y;
/** Without a sign that could stand behind another name, so that each run of characters is read for one name. */
const SESSION = /["'`]?((?:s:)?[\w+/~.%-]{16,}={0,2})/y;
const COOKIE = /[\w.%-]{1,200}=[^\s"'`;]{4,4000}(?:;[ \t]{0,3}[^\s"'`;]{1,4000}){0,50}/y;
const BETWEEN_ITEMS = /\s{0,20},\s{0,20}/y;

const LETTER = /\p{L}/u;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VARIABLE = /\{\{[^{}]*\}\}|\$\{[^{}]*\}/g;

/** In quotation marks only what stands for something else is code: a password may well look like a call. */
const isTemplate = (value: string): boolean => /^(?:\$[A-Z_][A-Z0-9_]*|\$\([^()]*\)|@\{[^{}]*\}|%(?:\(\w+\))?[sdvq]|%[A-Za-z_]+%|\{[\w.]*\}|KF_VAR_\w+)$/.test(value);
/** `hash(raw)`, also cut off at a quotation mark or a blank: `input(`, `Column(String(128),`, `decrypt(user`. */
const isCall = (value: string): boolean => isNumbered(/^\w*(?=[([])/.exec(value)?.[0] ?? '') || /^[A-Za-z_$][A-Za-z_$.!?]*[([]/.test(value) || /^[A-Za-z_$][\w$.!?]*[([](?:.*[([,)\]])?$/.test(value);
/** `secrets.kind.apiKey` */
const isPath = (value: string): boolean => /^[A-Za-z_$][a-z_$]*(?:\.[A-Za-z_$][a-zA-Z_$]*){2,}$/.test(value);
/** `error.password.tooShort`, the name of a text about one. */
const isPathOfPassword = (value: string): boolean => isPath(value) && value.split('.').some((part) => IS_PASSWORD.test(part));
/** A variable, a call or an attribute of a program. */
const isCode = (value: string): boolean =>
  isTemplate(value) ||
  isCall(value) ||
  /^(?:\$\(|@\{|![A-Z][A-Za-z]+$|[$@:][A-Za-z_]+$)/.test(value) ||
  /^(?:req|request|process|os|env|config|settings|self|this|ctx|context|options|opts|data|user|body|params|props|event|input|inputs|args|credentials|creds|secrets|vault|var|local|module|import)\.[\w$.?!]+$/i.test(value) ||
  /^!![A-Za-z_$][\w$.?]*$/.test(value) ||
  /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*\?\.[A-Za-z_$][\w$.?]*$/.test(value) ||
  isPath(value);

/** `kXqRzTbwMpLa`, but not `userPassword`, `PostgreSQL`: most of its parts are too short for a word or have no vowel. */
const hasStrangeCapitals = (word: string): boolean => {
  if (!/[a-z][A-Z]/.test(word) || !/^[A-Za-z]{6,}$/.test(word)) return false;
  const parts = word.match(/[A-Z]{2,}(?![a-z])|[A-Z]?[a-z]+|[A-Z]/g) ?? [];
  const strange = parts.filter((part) => !/^(?:https?|html|css|xml|sql|jwt|fn|db|id|js|ts|my|by|to|ok|no|on|in|is|of|up)$/i.test(part) && (part.length < 3 || !/[aeiouy]/i.test(part))).length;
  return strange >= 2 && strange * 2 >= parts.length;
};

/** What a documentation has in place of a credential. */
const isPlaceholder = (value: string, isQuoted = false): boolean =>
  (isQuoted ? /^(?:<[\p{L}_ .:/-]*\d{0,3}>|<[^<> ]+ [^<>]+>|\[[\p{L}_ .:/-]*\d{0,3}\])$/u.test(value) && !hasStrangeCapitals(value.slice(1, -1)) : /^(?:<[^<>]*>|\[[^[\]]*\])$/.test(value)) ||
  /^(?:[*•x.…_#-]+)$|x{6,}|^your[-_ ]|[-_ ]here$/i.test(value) ||
  // Without its end, because it was cut off at a blank.
  (!isQuoted && /^[<[][\p{L}_-]*$/u.test(value)) ||
  (!/\d/.test(value) &&
    /^(?:your.*|(?:my|some|change|enter|insert|example|sample|dummy|test|a|the|new|old|db|user|admin)?[-_ ]?(?:me|it|this|pass(?:wd|word|phrase|code)?|pwd|pw|token|secret|(?:api|secret|access)?[-_ ]?key|credentials?)(?:[-_ ]?(?:me|it|this|pass(?:wd|word)?|token|secret|key))*)$/i.test(
      value,
    ));

/** What a program, a schema or a sentence says about a credential. */
const ORDINARY = new Set(
  `a an the not no none nil null undefined unknown true false yes on off and or but if as so than that this it its your is are was be in of to at by for from with without
  string text str number int integer bool boolean object array list date bytes binary varchar uuid any never void optional required mandatory unique hidden masked encrypted hashed plain redacted
  wrong incorrect invalid valid missing absent empty blank weak strong short long old new same different correct ok good bad high low medium expired revoked rotated active inactive disabled enabled unset set too
  basic bearer digest ntlm hmac oauth jwt header headers query cookie body form field input label name type value key auth login credential credentials example sample default placeholder admin user username email
  1password include omit same-origin strict lax none next`.split(/\s+/),
);
const isWord = (value: string): boolean => ORDINARY.has(value.toLowerCase()) || IS_PASSWORD.test(value) || /^(?:トークン|シークレット)$/.test(value);
/** `sha256`, `OAuth2`, `mind.8`, `2FA`, `8-20`, a day. */
const isNumbered = (value: string): boolean =>
  /^(?:sha|md|aes|rsa|hs|rs|es|ps|bcrypt|argon|scrypt|pbkdf|oauth|base|utf|iso|(?:n?var)?char|u?int|float|string|ed|id_ed|v|ver|version|tls|ssl|http|s|k|ec|step|page|row|type|level|option|example|line|table|section|version|min|max|mind|minimum|ca|approx|nr|no|abs|art|kap|fig|abb)[-_.]?\d{1,5}(?:[a-z]{0,3}|[-_.][\w.-]{0,6})$/i.test(
    value,
  ) ||
  /^\d{1,4}(?:[hdwmysbkx]|ms|sec|min|[km]b|gb|fa|px|pt|em|rem|st|nd|rd|th|bits?|days?|hours?|minutes?|months?|chars?|characters|digits|letters|bytes)$/u.test(value) ||
  /^\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?$/.test(value);
const isPlaceOnDisk = (value: string): boolean => /:\/\//.test(value) || /^(?:\.{0,2}|~)\/(?:[a-z._-]+\/)*[a-z._-]*\d{0,4}$/i.test(value) || /\.(?:pem|key|json|txt|env|ya?ml|[jt]sx?|py|crt|cfg|ini|conf)$/i.test(value);

/** Has letters with digits or signs in it, or capitals here and there, as credentials have and words have not. */
const isMixed = (word: string): boolean => LETTER.test(word) && (/[\d!@#$%^&*+=?~|\\]/.test(word.replace(/[!?*=]+$/, '')) || hasStrangeCapitals(word)) && !isNumbered(word);

/** Several words that speak about a password, and are not one of several words. */
const isMessage = (words: string[]): boolean =>
  words.length > 10 ||
  words.every((w) => isWord(w.replace(/[.,;:!?]+$/, ''))) ||
  PASSWORD_WITHIN.test(words.join(' ')) ||
  words.some(
    (w) =>
      /^(?:must|should|shall|can(?:not)?|can't|may|is|are|was|has|have|be|not|no|the|your|you|a|an|of|for|to|at|in|with|and|or|please|enter|confirm|choose|type|set|reset|required|optional|invalid|incorrect|wrong|missing|least|min|max|minimum|maximum|characters?|letters?|digits?|string|muss|soll|darf|ist|sind|bitte|ihr|dein|der|die|das|ein|eine|und|oder|nicht|kein|mindestens|höchstens|zeichen|eingeben|falsch|doit|est|le|la|les|votre|un|une|et|ou|pas|au|moins|caractères|obligatoire|debe|es|el|su|tu|una|y|o|al|menos|caracteres|obligatoria|requerida)$/i.test(
        w.replace(/^[("']+|[.,;:!?)"']+$/g, ''),
      ) || IS_PASSWORD.test(w.replace(/[.,;:!?)"']+$/, '')),
  );

interface Found {
  isPassword: boolean;
  /** A PIN has digits, and a pin of a chip has a name. */
  isPin: boolean;
  isPlural: boolean;
  /** The text gives it as the value of a setting, so a single word is one too. */
  isSetting: boolean;
  /** In quotation marks, so all of it belongs to the value. */
  isQuoted?: boolean;
  /** Between backticks, where a command or an address stands more often than a password of several words. */
  isInCode?: boolean;
}

function isValue(written: string, { isPassword, isPin, isPlural, isSetting, isQuoted = false, isInCode = false }: Found): boolean {
  const value = written.replace(VARIABLE, '').trim();
  if (
    value === '' ||
    value.includes(SECRET_REDACTION_SENTINEL) ||
    isPlaceholder(value, isQuoted) ||
    (isQuoted ? isTemplate(value) || (isPassword ? isPathOfPassword(value) : isPath(value)) || (isInCode && /^[\w$.]+\(.*\)$/.test(value)) : isCode(value)) ||
    (isPlaceOnDisk(value) && !(isQuoted && /^\/[^/]*$/.test(value))) ||
    isWord(value)
  )
    return false;
  const words = value.split(/\s+/);
  if (words.length > 1 && isQuoted && !isInCode && isSetting && isPassword) return !isMessage(words);
  if (words.length > 1) return words.some((w) => w.length >= 6 && isMixed(w.replace(/^[("']+|[.,;:!?)"']+$/g, '')));
  if (/^\d+$/.test(value)) return isPassword ? value.length >= 4 : isSetting && !isPlural && value.length >= 8;
  if (isPin) return false;
  if (isSetting) return value.length >= 3 && (LETTER.test(value) || (isQuoted && value.length >= 8 && /[^\d\s.,:/-]/.test(value))) && !isNumbered(value);
  return value.length >= (isPassword ? 4 : 6) && isMixed(value);
}

/** `name: value` and the like, in prose, settings, code, tables and commands. */
function afterNames(text: string): Place[] {
  const places: Place[] = [];
  let at = 0;
  let isInTable = false;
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
      if (isValue(text.slice(from, end), { ...found, isSetting: found.isSetting || takesQuoted, isQuoted: true, isInCode: quote.endsWith('`') })) places.push([from, end]);
      at = Math.min(text.length, end + quote.length);
      return true;
    }
    const start = at;
    let value = read(BARE)?.[0] ?? '';
    const cut = value.search(isTag ? /</ : isInTable ? /[,;&](?=[\w-]{1,60}[=:])|<\/|\|/ : /[,;&](?=[\w-]{1,60}[=:])|<\//);
    if (cut >= 0) value = value.slice(0, cut);
    value = trimmed(value);
    at = start + value.length;
    if (value && isValue(value, found)) {
      if (cut < 0 && at === start + LONGEST) read(REST);
      places.push([start, at]);
    }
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
    // `re-pin` is a verb, and `case 'password':` a branch of a program.
    if (/^re-pin$/i.test(whole) || /\bcase[ \t]{1,3}["'`]$/.test(before)) continue;
    const isConstant = /^[A-Z][A-Z0-9_]*$/.test(whole);
    const isFlag = whole.startsWith('--');
    const ahead = before.slice(0, before.length - (whole.length - name.length));
    const inQuotes = /["']$/.test(ahead);
    isInTable = ahead.includes('|');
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
      if (!read(TYPE)) read(REMARK);
      const isDefault = (/(?:env|get|getOrDefault)\(["']$/i.test(ahead) && read(DEFAULT_VALUE) !== null) || (password !== undefined && whole === name && ahead.endsWith('.') && read(ARGUMENT) !== null);
      let match = isDefault ? null : read(SIGN);
      if (!match && !isDefault) {
        at = nameEnd;
        match = read(SIGN);
      }
      sign = isDefault ? '=' : match?.[1]?.toLowerCase();
      isInTable ||= sign === '|';
      // `--password x`, `password 'x'`
      if (!sign && !(read(BLANK) && (isFlag || /["'`]/.test(text.charAt(at))))) continue;
      // `"password" is checked` speaks about it.
      if (sign && !/[:=：＝]/.test(sign)) found.isSetting = isFlag;
      if (sign === ':' && read(BLOCK_TEXT)) found.isSetting = true;
      if (sign === ':' || sign === '：') read(NEXT_LINE);
    }
    const isAssigned = sign === '=' && at === nameEnd + 1;
    if (isAssigned && (/[?&]$/.test(before) || /^[^\s&"'`]{1,200}&/.test(text.slice(at, at + 201)))) found.isSetting ||= found.isPassword;
    if (isConstant && (sign === '=' || sign === ':')) found.isSetting = true;
    if (session) {
      const value = read(SESSION)?.[1];
      if (value && isSession(value) && isMixed(value.replace(/%[0-9A-F]{2}/gi, ''))) places.push([at - value.length, at]);
      continue;
    }
    if (other && /cookies?$/i.test(other)) {
      read(OPENING);
      const start = at;
      const value = read(COOKIE)?.[0];
      if (value && !isPlaceholder(value.slice(value.indexOf('=') + 1)) && value.replace(VARIABLE, '') === value) {
        read(REST_OF_COOKIE);
        places.push([start, at]);
      }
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
      if (takesQuoted) read(WRAPPER);
      // Three of them open a text of several lines.
      if (/^(?:"""|''')[^"']/.test(text.slice(at, at + 4))) at += 2;
      readValue(found, isTag, takesQuoted);
    }
    NAME.lastIndex = Math.max(nameEnd, places.at(-1)?.[1] ?? 0);
  }
  return places;
}

/** Of a credential, also where nothing of the kind follows that `NAME` asks for: `It uses the key …`. */
const WORD_FOR_CREDENTIAL = new RegExp(
  `${PASSWORDS}|${OTHERS}|(?<![a-z])(?:keys?|jwts?|auth(?:entication)?|signatures?|log-?ins?|sign-?ins?|sign in|log in|pat|hmac)(?![a-z])|schlüssel|zugangsdaten|geheimnis|segreto|segredo|hemlighet|signatur|anmeld|jeton|(?<!\\p{L})clés?(?!\\p{L})|(?<![a-z])(?:clave|llave|chiave|chave|sleutel|klucz|nyckel)|ключ|токен|密钥|令牌|キー`,
  'iu',
);
/** The number of a version, a file or a thing in a flow, which is as random. */
const NUMBER_OF_VERSION = /(?<![a-z])(?:commits?|sha-?\d{0,3}|hash|digest|checksum|etag|rev(?:ision)?|step|run|node|flow|document|order|id)[ \t:=`"'@-]{0,4}$/i;
const FENCE = /^[ \t>]*(?:```|~~~)/;
const ITEM_OR_ROW = /^[ \t>]*(?:[-*+•][ \t]|\d{1,3}[.)][ \t]|\|)/;

/** So many lines behind one that has a word for a credential may still speak of it, and so many before it. */
const LINES_BEHIND = 3;
const LINES_BEFORE = 1;

/**
 * A long random word near a word for a credential: in its line, the one before and the next three. An item of a list and
 * a row of a table use up none, so that all of a list belongs to what introduces it, and a block of code counts as one line.
 */
function besideWords(text: string): Place[] {
  const lines = text.split('\n').map((line) => ({ line, isFence: FENCE.test(line), names: WORD_FOR_CREDENTIAL.test(line), isCovered: false }));
  const cover = (inOrder: typeof lines, count: number): void => {
    let left = 0;
    let isInBlock = false;
    let blockIsCovered = false;
    for (const at of inOrder) {
      if (at.isFence) {
        isInBlock = !isInBlock;
        blockIsCovered = isInBlock && (left > 0 || at.names);
        if (isInBlock && left > 0) left--;
      } else if (at.line.trim() && !(at.isCovered ||= at.names || blockIsCovered || left > 0)) continue;
      if (at.names) left = count;
      else if (!at.isFence && !isInBlock && at.line.trim() && left > 0 && !ITEM_OR_ROW.test(at.line)) left--;
    }
  };
  cover(lines, LINES_BEHIND);
  cover([...lines].reverse(), LINES_BEFORE);

  let start = 0;
  return lines.flatMap(({ line, isCovered }) => {
    const from = start;
    start += line.length + 1;
    return isCovered ? randomWords(line).map(([a, b]): Place => [from + a, from + b]) : [];
  });
}

/** Digits between capitals, as in base32 and in upper-case hex: `isMadeOfWords` takes each run of them for a word. */
const isCapitalsAndDigits = (word: string): boolean => /^[A-Z0-9]+$/.test(word) && /[A-Z]\d+[A-Z]/.test(word);
/** So few signs that some of them do not count as random. */
const isHex = (word: string): boolean => /^(?:[0-9a-f]{32,}|[0-9A-F]{32,})$/.test(word) && /\d/.test(word) && /[a-f]/i.test(word);
const randomWords = (line: string): Place[] =>
  [...line.matchAll(/[A-Za-z0-9][A-Za-z0-9+/_~.-]{31,}={0,2}/g)].flatMap(({ index, 0: run }): Place[] => {
    const [word] = splitTrailing(run, '.~-');
    const isRandom = (isHex(word) || (secretKind(word) !== null && (!isMadeOfWords(word) || isCapitalsAndDigits(word)))) && !isPlaceholder(word);
    return !isRandom || (/^[0-9a-f]+$/i.test(word) && NUMBER_OF_VERSION.test(line.slice(Math.max(0, index - 20), index))) ? [] : [[index, index + word.length]];
  });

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
      return written === '' || isPlaceholder(written) || (holds && !holds(value)) ? [] : [[start, start + value.length]];
    }),
  );

/** `{ name: 'X-Api-Key', value: '…' }`, and the password in `curl -u ann:…`. */
const inRows = (text: string): Place[] =>
  credentialPlacesInRows(
    text,
    (name) => new RegExp(`(?:${NAME.source})$`, 'iu').test(name.trim()),
    (value, name) => isValue(value, { isPassword: true, isPin: false, isPlural: false, isSetting: name !== undefined || !isPlaceholder(value), isQuoted: name !== undefined }),
  );
