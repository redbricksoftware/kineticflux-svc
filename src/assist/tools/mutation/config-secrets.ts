import { isDeepStrictEqual } from 'node:util';
import { AssistToolNameENUM, InputTypeENUM, RESERVED_NODE_DATA_KEYS, VERTEX_SAMPLE_OUTPUTS_KEY } from '@kineticflux/shared-dto';
import { holdsWrittenCredential, isCredentialName } from '@kineticflux/shared-dto/templates/writtenCredential';
import type { AssistToolWorkingFlowData } from '../types.js';
import { ADDRESS_CREDENTIALS, hasSecretForm, INVISIBLE, isOpaqueBuiltin, isSensitiveKey, isTooLongToRead, looksLikeBearerToken, redactSecretsDeep, SECRET_REDACTION_SENTINEL, secretKind, splitTrailing } from './secret-pattern-detector.js';
import { credentialPlacesIn, joined, type JsonPart, jsonPartsOf, type Place, withoutInvisible, withoutNamesOfCookie } from './secrets-in-text.js';

/**
 * Secrets in the configuration of a step, told apart from ordinary values (svc-016-02, svc-023-02).
 *
 * `redactSecretsDeep` guesses, because it sees values of which nothing is known. Here the manifest
 * says which inputs hold a secret, so in the others only three things count as one: a form that only
 * credentials have, a literal under a credential's name, and random characters where neither the
 * name nor the text itself explains them. The spreadsheet of a step and the `key` of an S3 object pass.
 *
 * Only the name of an input that a manifest declares is trusted that far. The names inside a value,
 * those of headers or of what a vendor answers, come from anywhere: for them the strict rule of
 * `isSensitiveKey` applies, with the exceptions listed here (svc-926-01, svc-926-03).
 *
 * A text can hold names with values itself: JSON, headers, a form body, a command. They are judged as
 * those of a value, and only the credential in the text is replaced (svc-955-01).
 *
 * What cannot be told apart passes: a credential without any form of its own (32 hex digits, say)
 * in a field that is named like an identifier, and one that is split over two fields.
 */

interface ConfigInput {
  name: string;
  type: unknown;
}

/** What stands beside a value: a name, and whether a manifest declares it. */
interface Label {
  name: string;
  declared: boolean;
}

const segmentsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

/** The exceptions to `isSensitiveKey` inside a value. Every other word of the name has to be one of these. */
const HARMLESS_KEY = words('issue project epic partition sort routing primary foreign object idempotency');
const HARMLESS_TOKEN = words('page next previous prev continuation sync type count limit max min');
/** The things of which a random identifier is ordinary. Not a session, a link or a device. */
const THINGS = words(
  'spreadsheet sheet drive file folder document doc database source page block parent calendar event message thread record table base view form template project issue task order customer invoice product item flow run vertex node workspace team channel space site list board card contact company deal campaign commit build job object asset image video media voice view',
);
/** The places in a list, and other things that are called by an identifier without the word `id`. */
const PLACES = words('next previous prev start starting end ending after before since page cursor offset marker bookmark voice view');

/** `token_count`, `password_policy`: what is said about a credential, not the credential. */
const ABOUT = words('count limit usage policy length type expiry expires ttl');

const restOf = (name: string, last: ReadonlySet<string>): string[] | null => {
  const segments = segmentsOf(name);
  return last.has(segments.at(-1) ?? '') ? segments.slice(0, -1) : null;
};
const isOnly = (rest: string[] | null, allowed: ReadonlySet<string>): boolean => rest !== null && rest.length > 0 && rest.every((s) => allowed.has(s));
const isListToken = (name: string): boolean => isOnly(restOf(name, words('token')), HARMLESS_TOKEN);

function holdsCredential({ name, declared }: Label): boolean {
  if (declared) return isCredentialName(name);
  // First what is quickly asked: a text of 2 MB can have 300,000 names.
  const seen = name.replace(INVISIBLE, '');
  if (/cookie/i.test(seen) && ['cookie', 'cookies', 'set cookie'].includes(segmentsOf(seen).join(' '))) return true;
  // A bare `key` is judged with its text, see `isWhollySecret`.
  if (!isSensitiveKey(seen)) return false;
  const segments = segmentsOf(name);
  return !ABOUT.has(segments.at(-1) ?? '') && !isListToken(name) && !isOnly(restOf(name, words('key')), HARMLESS_KEY) && segments.join(' ') !== 'key';
}

const IDENTIFIER_WORDS = words('id ids key token cursor arn urn url uri link path hash sha checksum etag digest ref guid uuid name file folder directory bucket object sid model version range table dataset topic queue channel prefix filename slug');
/** Declared inputs that take the identifier of a thing, or a place in a list, under a name of its own. */
const DECLARED_IDENTIFIER_WORDS = words(
  'voice view bookmark marker after before offset next since start end base owner assignee assignees collection container database catalog project pipeline workspace document documents index stream repo branch deployment identifier eid bitlink shortcode company objects',
);

/** Whether random characters are ordinary under this name. */
function namesIdentifier({ name, declared }: Label): boolean {
  if (declared) return segmentsOf(name).some((s) => IDENTIFIER_WORDS.has(s) || DECLARED_IDENTIFIER_WORDS.has(s));
  const thing = restOf(name, words('id ids sha hash etag checksum'));
  return segmentsOf(name).every((s) => PLACES.has(s)) || isListToken(name) || thing?.length === 0 || isOnly(thing, THINGS) || name === 'model';
}

const WORD = /^(?:[A-Z]?[a-z]{1,20}|[A-Z]{1,20})?\d{0,4}$|^\d+(?:[a-z]{1,2})?$/;
/** Words and numbers, as in a path or a slug, not random characters. */
export function isMadeOfWords(text: string): boolean {
  const parts = text
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return parts.every((p) => WORD.test(p)) && parts.join('').length / parts.length >= 3;
}

/** The `key` of an S3 object, a Jira issue or project, not that of a credential. */
const KEY_OF_THING = /^(?:[^\s:]*[/.][^\s:]*|[A-Z]{2,10}|[A-Z][A-Z0-9_]{1,9}-\d+)$/;

const withoutTemplates = (text: string): string => text.replace(/\{\{[^{}]*\}\}/g, '');

/** A value that is written out, not an expression or a reference that is resolved at run time. */
function isLiteral(text: string): boolean {
  const rest = withoutTemplates(text)
    .replace(/^\s*(?:bearer|basic|token)\b/i, '')
    .trim();
  return rest !== '' && !/^KF_VAR_[A-Za-z0-9_]+$/.test(rest);
}

/** base64 of `user:password`. */
function isBasicCredential(text: string): boolean {
  return /^[\x20-\x39\x3b-\x7e]*:[\x20-\x7e]+$/.test(Buffer.from(text, 'base64').toString('latin1'));
}

const hasLetterAndDigit = (text: string): boolean => /\d/.test(text) && /[a-z]/i.test(text);

/** Password, token, API key, secret key and client secret in Japanese and Thai (svc-981-03). */
const NAMES_WITHOUT_SPACES = 'パスワード|トークン|APIキー|秘密鍵|シークレット|รหัสผ่าน';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One word of random characters, also a short one. Only where the place says what it is for: a file or a row has such an id too. */
const isRandomWord = (text: string): boolean => /^[A-Za-z0-9+/=_~.-]{16,}$/.test(text) && !UUID.test(text) && !isMadeOfWords(text);

/** `session_id`, `JSESSIONID`: who has it is signed in (svc-1002-03). That of a conversation has the same name, but is a UUID or made of words. */
const namesSession = (name: string): boolean => /s(?:ess|id)/i.test(name) && /^sid$|(?:^| )(?:session(?: ids?)?|(?:php|j|asp)?sess(?:ion)?id|connect sid|koa sess(?: sig)?)$/.test(segmentsOf(name).join(' '));
/** A checkout at Stripe, which is called a session too, and a thing at Twilio, whose `sid` it is (svc-1008-05). They open nothing. */
const ID_OF_THING = /^(?:(?:cs|bps)_(?:test|live)_[A-Za-z0-9]+|[A-Z]{2}[0-9a-f]{32})$/;
/** Express writes `s:` and a signature into its cookie, and encodes both. */
export const isSession = (text: string): boolean => !ID_OF_THING.test(text) && isRandomWord(text.replace(/^s(?::|%3A)/i, '').replace(/%(?:2B|2F|3D)/gi, '+'));
const holdsSession = (name: string, text: string): boolean => namesSession(name) && isLiteral(text) && isSession(text.trim());

/** Credentials that a mark beside or around them gives away. Each has to be linear in the length of the text: it is applied to what a vendor or a webhook sends. */
export const MARKED_WITHOUT_NAME: ReadonlyArray<[form: RegExp, holds?: (value: string) => boolean]> = [
  [/\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{16,}/gi],
  ...ADDRESS_CREDENTIALS,
  // Who has the address of a webhook may post there.
  [/\bhooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]+\/[A-Za-z0-9/]{8,}/gi],
  [/\bdiscord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{10,25}\/[A-Za-z0-9_-]{20,}/gi],
  [/\bwebhook\.office\.com\/webhookb2\/[^\s"']{20,}/gi],
  // A link that sets a new password, signs in, or proves who somebody is, also with the user or a word in front of the token (svc-1002-03).
  [
    /\/(?:reset|(?:reset|forgot|set|new|change)[-_]?password|password[-_]?reset|(?:magic|login|signin)[-_]?link|(?:verify|confirm)(?:[-_]?(?:email|account))?|(?:account[-_]?)?recover(?:y)?|verification|confirmation|(?:accept[-_]?)?invit(?:e|ation)s?|join|activate)(?:\/[A-Za-z0-9_=-]{1,12})?\/([A-Za-z0-9_~.-]{16,})/gi,
    (token) => UUID.test(token) || isRandomWord(token),
  ],
  // Telegram bot.
  [/(?<![A-Za-z0-9])(?:bot)?\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g],
  [/[?&](?:token|sig|signature|x-amz-signature|auth|secret)=([^\s&#"'<>]{16,})/gi, hasLetterAndDigit],
  [/\bbasic\s+([A-Za-z0-9+/=]{8,})/gi, isBasicCredential],
  [/\bbearer\s+([A-Za-z0-9+/=_~.-]{8,})/gi, (token) => looksLikeBearerToken(splitTrailing(token, '.')[0])],
];

/** Those that a name in the text gives away. */
const MARKED_BY_NAME: typeof MARKED_WITHOUT_NAME = [
  [/\b(?:api_?key|access_?token|client_?secret|password|pwd)=([^\s&;"',]{8,})/gi, hasLetterAndDigit],
  [
    new RegExp(
      `(?:password|passwort|kennwort|passwd|passphrase|passcode|mot de passe|contrase(?:ñ|n)a|senha|wachtwoord|parola|has(?:ł|l)o|l(?:ö|o)senord|пароль|密码|密碼|비밀번호|(?:ş|s)ifre|${NAMES_WITHOUT_SPACES})["']?\\s{0,3}[:=：＝]\\s{0,3}["']?([^\\s"'\`,;<>]{6,200})`,
      'giu',
    ),
    hasLetterAndDigit,
  ],
];

/** With the first line of a private key. */
const MARKED: typeof MARKED_WITHOUT_NAME = [[/-----BEGIN (?:[A-Z]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g], ...MARKED_WITHOUT_NAME, ...MARKED_BY_NAME];

/** No credential is longer. Of a longer run the start decides: whatever follows is of the same characters. */
const LONGEST = 16_384;

/** The words of a text that have the form of a credential, by their place. */
export function wordsWithSecretForm(text: string): Place[] {
  return [...text.matchAll(/[A-Za-z0-9][A-Za-z0-9+/_~.-]{7,}/g)].flatMap(({ index, 0: run }): Place[] => {
    const [word] = splitTrailing(run, '.~-');
    const hasForm = (part: string): boolean => part.length >= 8 && hasSecretForm(part.slice(0, LONGEST));
    // An AWS secret access key has no prefix, but always this length and all kinds of characters.
    if (hasForm(word) || (/^[A-Za-z0-9+/]{40}$/.test(word) && /\d/.test(word) && /[a-z]/.test(word) && /[A-Z]/.test(word) && !isMadeOfWords(word))) return [[index, index + word.length]];
    let at = index;
    return word.split('/').flatMap((part): Place[] => {
      const start = at;
      at += part.length + 1;
      return hasForm(part) ? [[start, start + part.length]] : [];
    });
  });
}

/** `openaiCredential` with the id of a stored connection. The id opens nothing. */
const isConnectionId = ({ name }: Label, text: string): boolean => /^credentials?$/.test(segmentsOf(name).at(-1) ?? '') && UUID.test(text);

/** Whether the name of a text says that all of it is a credential. */
const isNamedCredential = (label: Label | undefined, text: string): boolean =>
  label !== undefined && ((holdsCredential(label) && isLiteral(withoutNamesOfCookie(label.name, text)) && !isConnectionId(label, text)) || (!label.declared && holdsSession(label.name, text)));

function isSecretText(raw: string, label: Label | undefined, formsOnly: boolean): boolean {
  if (isNamedCredential(label, raw)) return true;
  const text = withoutTemplates(raw.replace(INVISIBLE, ''));
  if (isWhollySecret(raw, label, formsOnly)) return true;
  if (MARKED.some(([form, holds]) => (holds ? [...text.matchAll(form)].some(([, value]) => holds(value)) : text.search(form) >= 0))) return true;
  return wordsWithSecretForm(text).length > 0;
}

/** What only the text as a whole can say: that it is random, or too long to be read. */
function isWhollySecret(raw: string, label: Label | undefined, formsOnly: boolean): boolean {
  const text = withoutTemplates(raw.replace(INVISIBLE, ''));
  // Asked of what is read from here on: what was left out stood between two runs.
  if (isTooLongToRead(text)) return true;
  if (formsOnly) return false;
  const trimmed = text.trim();
  // Inside a value a bare `key` is a credential to `isSensitiveKey`, unless the text is that of a thing.
  if (label && !label.declared && segmentsOf(label.name).join() === 'key' && isLiteral(raw) && !KEY_OF_THING.test(trimmed)) return true;
  const isRandom = secretKind(text) === 'entropy' || (/^[0-9a-f]{32,}$/i.test(trimmed) && /\d/.test(trimmed) && /[a-f]/i.test(trimmed));
  return isRandom && !ID_OF_THING.test(trimmed) && !(label && namesIdentifier(label)) && !isMadeOfWords(trimmed);
}

/** The rest of a value, up to a blank, to the next name (`password=…,user=…`) or to what closes it: `</`, or a quotation mark at the end of a value. */
const REST_OF_VALUE = /(?:(?![,;&][\w.-]{1,60}["']?[=:]|<\/|["'`](?:[\s,;}\])]|$))\S)*/y;
/** Where a value ends that a form or a name found only up to a sign, or up to a length. */
function endOfValue(text: string, from: number): number {
  REST_OF_VALUE.lastIndex = from;
  return from + splitTrailing(REST_OF_VALUE.exec(text)?.[0] ?? '', '.,;:!?)]}')[0].length;
}
/** `${DB_PASSWORD_1}` and `getPassword1()` stand for a value. */
const STANDS_FOR_VALUE = /^(?:\$\{[^{}]*\}?|[A-Za-z_$][\w$.]*\((?:.*\))?)[;,.]*$/;

/** The credentials that a mark beside them gives away, by their place. Only behind a name stands code: a password in an address may end like a call. */
const markedPlaces = (text: string): Place[] =>
  [...MARKED_WITHOUT_NAME, ...MARKED_BY_NAME].flatMap(([form, holds], i) => {
    const goesOn = i >= MARKED_WITHOUT_NAME.length;
    let done = 0;
    return [...text.matchAll(form)].flatMap((m): Place[] => {
      const value = m[1] ?? m[0];
      const start = m.index + m[0].lastIndexOf(value);
      const written = value.replaceAll('\0', '');
      if (start < done || written === '' || (goesOn && STANDS_FOR_VALUE.test(written)) || (holds && !holds(written))) return [];
      done = goesOn ? endOfValue(text, start + value.length) : start + value.length;
      return [[start, done]];
    });
  });

const BEGINNING_OF_KEY = /-----BEGIN (?:[A-Z]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
const END_OF_KEY = /-----END [A-Z ]{1,60}-----/g;
const LINE_OF_KEY = /[A-Za-z0-9+/=]{16}/;

/** Private keys. One without its end was cut off, and goes on to the end of the text. The mention of a first line is none. */
function keyPlaces(text: string): Place[] {
  const ends = [...text.matchAll(END_OF_KEY)].map((m) => m.index + m[0].length);
  const places: Place[] = [];
  let next = 0;
  for (const { index, 0: line } of text.matchAll(BEGINNING_OF_KEY)) {
    if (index < (places.at(-1)?.[1] ?? 0)) continue;
    while (next < ends.length && ends[next] <= index) next++;
    const from = index + line.length;
    const end = ends[next] ?? text.length;
    if (LINE_OF_KEY.test(text.slice(from, Math.min(end, from + 1_000)))) places.push([index, end]);
  }
  return places;
}

/** The credentials that their form gives away, by their place. An expression is none, and what is behind it does not belong to what is before it. */
function placesByForm(raw: string): Place[] {
  const { text: seen, placeIn } = withoutInvisible(raw);
  const text = seen.replace(/\{\{[^{}]*\}\}/g, (t) => '\0'.repeat(t.length));
  return [...markedPlaces(text), ...keyPlaces(text), ...wordsWithSecretForm(text)].map(([start, end]) => [placeIn(start), placeIn(end - 1) + 1]);
}

/** Of a longer text nobody waits for the parts. It is hidden as a whole if a word in it can be the name of a credential. */
const LONGEST_TEXT = 4_000_000;
const WORD_OF_CREDENTIAL = /key|token|secret|passw|pwd|authorization|bearer|credential|cookie/i;

interface Hidden<T = unknown> {
  hidden: T;
  found: boolean;
}
interface How {
  /** Random text is not taken for a secret, because nothing says what it is. */
  formsOnly?: boolean;
  /**
   * Of a text in which a form gives a credential away, only the place of it is hidden, not all of the text (svc-1023-01).
   * Only for what is shown. What can come back, as the configuration of a step or the stored arguments of a call,
   * is hidden whole: a mark inside a text cannot be told from a text that mentions the mark, and would be written.
   */
  byPlace?: boolean;
  /** What may stand in the place of a credential and is none: `token: expired` in a message (svc-1034-01). */
  isNone?: (value: string) => boolean;
}
const WHOLE: Hidden<string> = { hidden: SECRET_REDACTION_SENTINEL, found: true };

const replaceIn = (text: string, places: ReadonlyArray<readonly [start: number, end: number, by: string]>): string => {
  let at = 0;
  const parts = places.map(([start, end, by]) => {
    const part = text.slice(at, start) + by;
    at = end;
    return part;
  });
  return parts.join('') + text.slice(at);
};

/** The name that each value of an object has. */
function labelsIn(row: Record<string, unknown>): (key: string) => Label | undefined {
  // A row such as { key: 'X-Api-Key', value: '…' }: the name of the value stands beside it. With a `displayName` it is an input of a manifest.
  const declared = typeof row.displayName === 'string';
  const rowName = [row.key, row.name, row.header, row.fieldName].find((n) => typeof n === 'string');
  const isRow = 'value' in row || 'equals' in row || declared;
  return (key) => {
    if (key === 'value' && rowName !== undefined) return { name: rowName, declared };
    // The `key` of a row is a name itself, and a name is no credential's name.
    return isRow && (key === 'key' || key === 'fieldKey') ? undefined : { name: key, declared: false };
  };
}

/** The secrets in a JSON text, by their place. Null if one stands where a name does. */
function placesInJson(part: JsonPart, label: Label | undefined, how: How, parents: readonly object[]): Array<readonly [number, number, string]> | null {
  if (part.kind === 'text') {
    const { hidden, found } = hideInText(part.value, label, how, parents);
    return found ? [[part.start, part.end, part.write(hidden)]] : [];
  }
  if (part.kind === 'number') return label && holdsCredential(label) ? [[part.start, part.end, JSON.stringify(SECRET_REDACTION_SENTINEL)]] : [];
  if (part.kind === 'other') return [];
  if (part.kind === 'row' && part.entries.some(([name]) => isSecretText(name, undefined, true))) return null;
  const labelOf = part.kind === 'row' ? labelsIn(Object.fromEntries(part.entries.map(([name, p]) => [name, p.kind === 'text' ? p.value : undefined]))) : undefined;
  const inside = part.kind === 'row' ? part.entries.map(([name, p]) => placesInJson(p, labelOf?.(name), how, parents)) : part.items.map((p) => placesInJson(p, label, how, parents));
  return inside.some((i) => i === null) ? null : inside.flatMap((i) => i ?? []);
}

/** A text without the secrets in it. What stands around one stays as it was, if the text says where the secret begins and ends. */
function hideInText(text: string, label: Label | undefined, how: How, parents: readonly object[]): Hidden<string> {
  if (how.isNone?.(text)) return { hidden: text, found: false };
  if (isNamedCredential(label, text)) return WHOLE;
  if (text.length > LONGEST_TEXT && WORD_OF_CREDENTIAL.test(text)) return WHOLE;
  if (parents.length > 64) return WHOLE;
  let json: JsonPart[] | null;
  try {
    json = jsonPartsOf(text);
  } catch {
    return WHOLE; // Nested too deep to be looked through.
  }
  if (json) {
    // The text is one level itself, so that JSON in JSON in JSON comes to an end.
    const inside = json.map((part) => placesInJson(part, label, how, [...parents, {}]));
    if (inside.some((i) => i === null)) return WHOLE;
    const places = inside.flatMap((i) => i ?? []);
    return { hidden: replaceIn(text, places), found: places.length > 0 };
  }
  const places = credentialPlacesIn(
    text,
    (name) => holdsCredential({ name, declared: false }) || namesSession(name),
    (value, name) => !how.isNone?.(value) && (name === undefined || holdsCredential({ name, declared: false }) ? isLiteral(value) : holdsSession(name, value)),
  );
  const hide = (found: Place[], mark = (_: number): string => SECRET_REDACTION_SENTINEL): string =>
    replaceIn(
      text,
      found.map(([start, end]) => [start, end, mark(end - start)]),
    );
  const rest = hide(places);
  if (!how.byPlace) return isSecretText(rest, label, how.formsOnly ?? false) ? WHOLE : { hidden: rest, found: places.length > 0 };
  if (isWhollySecret(rest, label, how.formsOnly ?? false)) return WHOLE;
  // Without what was found, and with each other sign where it was.
  const others = placesByForm(hide(places, (length) => '\0'.repeat(length)));
  if (others.length === 0) return { hidden: rest, found: places.length > 0 };
  let done = 0;
  const longer = places.map(([start, end]): Place => [start, (done = end < done ? done : endOfValue(text, end))]);
  return { hidden: hide(joined([...longer, ...others])), found: true };
}

/** A copy of a value with each secret in it replaced, and whether there was one. */
function hideKnownSecrets(value: unknown, label: Label | undefined, how: How = {}, parents: readonly object[] = []): Hidden {
  if (typeof value === 'string') return hideInText(value, label, how, parents);
  if (typeof value === 'number') return label && holdsCredential(label) ? WHOLE : { hidden: value, found: false };
  if (typeof value !== 'object' || value === null || isOpaqueBuiltin(value)) return { hidden: value, found: false };
  if (parents.length > 64 || parents.includes(value)) return { hidden: SECRET_REDACTION_SENTINEL, found: true };
  const path = [...parents, value];
  if (Array.isArray(value)) {
    const items = value.map((v) => hideKnownSecrets(v, label, how, path));
    return { hidden: items.map((i) => i.hidden), found: items.some((i) => i.found) };
  }
  const row = value as Record<string, unknown>;
  const labelOf = labelsIn(row);
  const entries = Object.entries(row).map(([k, v]) => [k, hideKnownSecrets(v, labelOf(k), how, path)] as const);
  return { hidden: Object.fromEntries(entries.map(([k, h]) => [k, h.hidden])), found: entries.some(([, h]) => h.found) };
}

/** Whether an input for a connection holds one: many are named like a credential, as in `openaiCredential` (svc-946-01). */
export const holdsConnection = (input: { type: unknown }, value: unknown): boolean => input.type === InputTypeENUM.CONNECTOR_INSTANCE && typeof value === 'string' && UUID.test(value);

const REFERENCE = /^(?:KF_VAR_[A-Za-z0-9_]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** The value of one field with every secret replaced by the sentinel, and whether there was one. */
export function hideSecretsInField(input: ConfigInput | undefined, value: unknown, how: How = {}): Hidden {
  if (!input) return broad(value);
  if (holdsConnection(input, value)) return { hidden: value, found: false };
  if (input.type === InputTypeENUM.SECRET || input.type === InputTypeENUM.SECRET_FILE) {
    // It takes a reference. Any other text in it is the secret, whatever it looks like.
    return typeof value === 'string' && value !== '' && !REFERENCE.test(value) ? { hidden: SECRET_REDACTION_SENTINEL, found: true } : broad(value);
  }
  if (!isCredentialName(input.name)) return hideKnownSecrets(value, { name: input.name, declared: true }, how);
  // An ordinary input that holds a credential all the same: the `apiKey` of the webhook trigger, the `verifyToken` of WhatsApp. Any text in it is the secret.
  if (holdsWrittenCredential(input.name, value)) return { hidden: SECRET_REDACTION_SENTINEL, found: true };
  const known = hideKnownSecrets(value, undefined);
  return known.found ? known : broad(value);
}

/** The check for a value of which nothing is known. */
function broad(value: unknown): Hidden {
  const hidden = hideKnownSecrets(redactSecretsDeep(value), undefined).hidden;
  return { hidden, found: JSON.stringify(hidden) !== JSON.stringify(value) };
}

const withoutSecrets = (value: unknown): unknown => broad(value).hidden;

/**
 * A copy without the secrets of a value that comes with no manifest, such as the result of a tool or
 * an answer in a form. The names beside the values say what they are for. `formsOnly` is for values
 * that nothing names at all, the free inputs of a run: random text in them is not taken for a secret.
 * Of a longer text only the credentials are hidden, unless `byPlace` is false.
 */
export function hideSecretsInValue(value: unknown, name?: string, formsOnly = false, byPlace = true, isNone?: How['isNone']): unknown {
  return hideKnownSecrets(value, name === undefined ? undefined : { name, declared: false }, { formsOnly, byPlace, isNone }).hidden;
}

const RUN_INPUTS_SHOWN = 2_000;

/** The inputs of a run, for the person who is asked to confirm it. */
export function describeRunInputs(inputs: Record<string, unknown> | undefined): string {
  if (!inputs || Object.keys(inputs).length === 0) return '';
  const text = JSON.stringify(hideSecretsInValue(inputs, undefined, true));
  // eslint-disable-next-line no-restricted-syntax -- the credentials were taken out of the inputs above
  return ` Inputs: ${text.length > RUN_INPUTS_SHOWN ? `${text.slice(0, RUN_INPUTS_SHOWN)}… (${text.length - RUN_INPUTS_SHOWN} more characters)` : text}`;
}

/** Why a run cannot take these inputs, or null. A production run is confirmed first, and then runs from the stored arguments, which hold no secrets. */
export function runInputsProblem(mode: 'test' | 'prod', inputs: Record<string, unknown> | undefined): string | null {
  if (holdsSentinel(inputs)) return `inputs contain ${SECRET_REDACTION_SENTINEL}, which stands for a value that is hidden from you. Ask the user for the value.`;
  if (mode === 'prod' && hideKnownSecrets(inputs, undefined, { formsOnly: true }).found) return 'inputs contain a credential. Keep it in a secret field or a connection of the flow, not in the inputs of a run.';
  return null;
}

/** Stands in for a mark, to see whether the place that it is in is one for a credential. */
const ORDINARY = 'ordinary1text';
const withOrdinary = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null), (_, v: unknown) => (typeof v === 'string' ? v.replaceAll(SECRET_REDACTION_SENTINEL, ORDINARY) : v)) as unknown;
const countOf = (value: unknown, text: string): number => (JSON.stringify(value) ?? '').split(text).length - 1;
const marksIn = (value: unknown): number => countOf(value, SECRET_REDACTION_SENTINEL);
/** Those that are a whole value, also in a JSON text. */
const wholeMarksIn = (value: unknown): number => [...(JSON.stringify(value) ?? '').matchAll(/(?:^|[:,[](?:\s|\\+[nrt])*)\\*"\[REDACTED\]\\*"/g)].length;

/** Whether a value, or a part of a text in it, stands for one that was hidden. Written into a flow it would replace the real one. A text that only mentions the mark does not. */
export function holdsSentinel(value: unknown): boolean {
  if (marksIn(value) === 0) return false;
  if (wholeMarksIn(value) > 0) return true;
  const probe = withOrdinary(value);
  return countOf(hideKnownSecrets(probe, undefined, { formsOnly: true }).hidden, ORDINARY) < countOf(probe, ORDINARY);
}

type Manifests = ReadonlyArray<{ componentId: string; inputs?: readonly unknown[] }>;
type Graph = Pick<AssistToolWorkingFlowData, 'nodes'>;

const configOf = (node: Graph['nodes'][number]): Record<string, unknown> => node.data ?? {};

/** The declared inputs of each component. */
const COMPONENT_INPUTS_CACHE = new WeakMap<Manifests, { length: number; map: ReadonlyMap<string, readonly ConfigInput[] | undefined> }>();

export const componentInputs = (manifests: Manifests): ReadonlyMap<string, readonly ConfigInput[] | undefined> => {
  const cached = COMPONENT_INPUTS_CACHE.get(manifests);
  if (cached && cached.length === manifests.length) return cached.map;
  const map = new Map(manifests.map((m) => [m.componentId, m.inputs as readonly ConfigInput[] | undefined]));
  COMPONENT_INPUTS_CACHE.set(manifests, { length: manifests.length, map });
  return map;
};
type InputsOf = ReturnType<typeof componentInputs>;

/** A stored sample is the data of a real run. That there is one may be seen. */
const withoutSampleData = (samples: unknown): unknown =>
  Array.isArray(samples) ? samples.map((s: unknown) => (typeof s === 'object' && s !== null && 'data' in s ? { ...s, data: SECRET_REDACTION_SENTINEL } : SECRET_REDACTION_SENTINEL)) : SECRET_REDACTION_SENTINEL;

/** One value in the configuration of a step, for people who may not edit the flow. */
function hideInStep(name: string, value: unknown, inputs: readonly ConfigInput[] | undefined): unknown {
  if (RESERVED_NODE_DATA_KEYS.has(name)) return value;
  if (name === VERTEX_SAMPLE_OUTPUTS_KEY) return withoutSampleData(value);
  const input = inputs?.find((i) => i.name === name);
  if (input) return hideSecretsInField(input, value).hidden;
  // `config` belongs to the canvas, which cannot show the step without it.
  if (inputs && name === 'config') return withoutSecrets(value);
  // Nobody knows what it is: an input that the component no longer has, or a component that is gone (svc-941-02).
  return value === null || value === undefined || value === '' || typeof value === 'boolean' ? value : SECRET_REDACTION_SENTINEL;
}

/** The configuration of a step for people who may not edit the flow. What the manifest does not know is hidden. */
export function hideSecretsInStep(data: Record<string, unknown>, inputsOf: InputsOf): Record<string, unknown> {
  const inputs = inputsOf.get(data.componentId as string);
  return Object.fromEntries(Object.entries(data).map(([name, value]) => [name, hideInStep(name, value, inputs)]));
}

/** A copy of the graph for the model, with each value judged by the input that it is in. */
export function hideSecretsInGraph<G extends Graph>(flow: G, manifests: Manifests): G {
  if (!flow.nodes?.length) return flow;
  const inputsOf = componentInputs(manifests);
  const nodes = flow.nodes.map((node) => {
    const data = configOf(node);
    const hidden = (inputsOf.get(data.componentId as string) ?? []).filter((i) => i.name in data).map((i) => [i.name, hideSecretsInField(i, data[i.name]).hidden]);
    return { ...node, data: { ...data, ...(Object.fromEntries(hidden) as object) } };
  });
  return { ...flow, nodes };
}

/** A sample without its data, in the copy of a step, is of no use, and nobody could enter it again: it is left out. */
function withoutHiddenSamples(samples: unknown): unknown {
  if (!Array.isArray(samples)) return samples;
  const seen = samples.filter((s: { data?: unknown } | null) => s?.data !== SECRET_REDACTION_SENTINEL);
  return seen.length > 0 || samples.length === 0 ? seen : undefined;
}

/**
 * The graph with the stored value wherever it holds what `hideSecretsInStep` shows for that value.
 * A canvas that was loaded without the right to edit would else write the mark over the secret (svc-933-05).
 */
export function keepHiddenSecrets<G extends Graph>(next: G, stored: Graph, manifests: Manifests): G {
  const inputsOf = componentInputs(manifests);
  const shown = new Map(stored.nodes.map((n) => [n.id, hideSecretsInStep(configOf(n), inputsOf)]));
  const real = new Map(stored.nodes.map((n) => [n.id, configOf(n)]));
  const nodes = next.nodes.map((node) => {
    const data = configOf(node);
    const mark = shown.get(node.id);
    const kept = Object.entries(data).flatMap(([name, value]) => {
      if (mark && mark.componentId === data.componentId && name in mark && isDeepStrictEqual(value, mark[name])) return [[name, real.get(node.id)?.[name]]];
      const samples = name === VERTEX_SAMPLE_OUTPUTS_KEY ? withoutHiddenSamples(value) : value;
      return samples === undefined ? [] : [[name, samples]];
    });
    return { ...node, data: Object.fromEntries(kept) as typeof node.data };
  });
  return { ...next, nodes };
}

/**
 * The values of a graph that still hold the mark after `keepHiddenSecrets`: a table of which another
 * row was changed, a copy of a step. Saved, they would replace the credential (svc-941-03). An ordinary
 * text that is the same as the mark is not one of them.
 */
export function marksWithoutValue(next: Graph, stored: Graph | null, manifests: Manifests): Array<{ nodeId: string; inputName: string }> {
  const inputsOf = componentInputs(manifests);
  const before = (stored?.nodes ?? []).map((n) => ({ id: n.id, real: configOf(n), shown: hideSecretsInStep(configOf(n), inputsOf) }));
  return next.nodes.flatMap((node) => {
    const data = configOf(node);
    const same = before.filter((b) => b.real.componentId === data.componentId);
    const isMark = ([name, value]: [string, unknown]): boolean => {
      if (marksIn(value) === 0) return false;
      if (same.some((b) => b.id === node.id && isDeepStrictEqual(value, b.real[name]))) return false;
      // The copy of a step, or of one of its fields.
      if (same.some((b) => isDeepStrictEqual(value, b.shown[name]) && !isDeepStrictEqual(value, b.real[name]))) return true;
      // The field had a hidden value, and has a mark more than was stored.
      if (same.some((b) => b.id === node.id && wholeMarksIn(b.shown[name]) > wholeMarksIn(b.real[name]) && wholeMarksIn(value) > wholeMarksIn(b.real[name]))) return true;
      const inputs = inputsOf.get(data.componentId as string);
      const probe = withOrdinary(value);
      return countOf(hideInStep(name, probe, inputs), ORDINARY) < countOf(probe, ORDINARY);
    };
    return Object.entries(data)
      .filter(isMark)
      .map(([inputName]) => ({ nodeId: node.id, inputName }));
  });
}

/**
 * The arguments of a tool call as the browser and the conversation may have them. For a tool that
 * edits the flow, each value is judged by the input it is meant for, as the tool itself does, so
 * that a confirmed call can still be run from the stored arguments.
 */
export function hideSecretsInToolArgs(toolName: string, args: unknown, flow: AssistToolWorkingFlowData | undefined, components: unknown): unknown {
  const edit = args as Record<string, unknown> | null;
  if (typeof edit !== 'object' || edit === null) return withoutSecrets(args);
  if (toolName === (AssistToolNameENUM.RUN_FLOW as string) || toolName === (AssistToolNameENUM.RUN_FLOW_BY_ID as string)) {
    const { inputs, ...rest } = edit;
    return { ...(withoutSecrets(rest) as object), ...(inputs === undefined ? {} : { inputs: hideKnownSecrets(inputs, undefined, { formsOnly: true }).hidden }) };
  }
  if (!flow) return withoutSecrets(args);
  const inputOf = (componentId: unknown, field: unknown) =>
    (components as { listManifests: () => ReadonlyArray<{ componentId: string; inputs: ConfigInput[] }> })
      .listManifests()
      .find((m) => m.componentId === componentId)
      ?.inputs.find((i) => i.name === field);
  const setField = (change: unknown): unknown => {
    if (typeof change !== 'object' || change === null || !('value' in change)) return withoutSecrets(change);
    const { value, ...rest } = change as { vertexId?: unknown; fieldName?: unknown; value: unknown };
    const componentId = (flow.nodes.find((n) => n.id === rest.vertexId)?.data as { componentId?: unknown } | undefined)?.componentId;
    return { ...(withoutSecrets(rest) as object), value: hideSecretsInField(inputOf(componentId, rest.fieldName), value).hidden };
  };
  const config = (node: unknown, key: 'config' | 'initialConfig'): unknown => {
    const { [key]: values, ...rest } = (node ?? {}) as Record<string, unknown>;
    if (typeof values !== 'object' || values === null || Array.isArray(values)) return withoutSecrets(node);
    const hidden = Object.entries(values as Record<string, unknown>).map(([field, value]) => {
      const input = inputOf(rest.componentId, field);
      return [field, input ? hideSecretsInField(input, value).hidden : (withoutSecrets({ [field]: value }) as Record<string, unknown>)[field]];
    });
    return { ...(withoutSecrets(rest) as object), [key]: Object.fromEntries(hidden) as unknown };
  };
  switch (toolName as AssistToolNameENUM) {
    case AssistToolNameENUM.SET_FIELD_VALUE:
      return setField(edit);
    case AssistToolNameENUM.PROPOSE_FLOW_FIX:
      return Array.isArray(edit.changes) ? { ...(withoutSecrets({ ...edit, changes: null }) as object), changes: edit.changes.map(setField) } : withoutSecrets(args);
    case AssistToolNameENUM.ADD_NODE:
      return config(edit, 'initialConfig');
    case AssistToolNameENUM.GENERATE_FLOW:
      return Array.isArray(edit.nodes) ? { ...(withoutSecrets({ ...edit, nodes: null }) as object), nodes: edit.nodes.map((n) => config(n, 'config')) } : withoutSecrets(args);
    default:
      return withoutSecrets(args);
  }
}
