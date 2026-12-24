/**
 * Names with values in a text: JSON, headers, a form body, a command line (svc-955-01).
 *
 * Only finds them. Whether a value is a credential is decided by `config-secrets.ts`. Every step is
 * linear in the length of the text, because it is applied to what a vendor or a webhook sends.
 */
import { INVISIBLE } from './secret-pattern-detector.js';

/** A value in a JSON text, with its place. Text without quotes is one too, `{{ }}` and `true` are `other`. */
export type JsonPart = { start: number; end: number } & (
  { kind: 'text'; value: string; write: (value: string) => string } | { kind: 'number'; value: number } | { kind: 'other' } | { kind: 'list'; items: JsonPart[] } | { kind: 'row'; entries: ReadonlyArray<readonly [name: string, part: JsonPart]> }
);

const DEEPEST = 64;
class NoJson extends Error {}
/** One for all: a list can hold 100,000 texts that are none, and each new error would record where it was made (svc-968-07). */
const NO_JSON = new NoJson();

function readJson(text: string, wholeTemplates: boolean): JsonPart[] {
  let at = 0;
  const space = (): void => {
    while (/[\s\uFEFF]/.test(text.charAt(at))) at++;
  };
  const template = (): boolean => {
    if (!text.startsWith('{{', at)) return false;
    const end = text.indexOf('}}', at);
    if (end < 0) throw NO_JSON;
    at = end + 2;
    return true;
  };
  /** The text, and how another one is written in its place. */
  const quoted = (): { value: string; write: (value: string) => string } => {
    const start = at++;
    while (text[at] !== '"') {
      if (at >= text.length) throw NO_JSON;
      if (wholeTemplates && template()) continue;
      at += text[at] === '\\' ? 2 : 1;
    }
    at++;
    try {
      return { value: JSON.parse(text.slice(start, at)) as string, write: JSON.stringify };
    } catch {
      // A line break inside, or quotes inside an expression.
      return { value: text.slice(start + 1, at - 1), write: (value) => `"${value}"` };
    }
  };
  const bare = (start: number): JsonPart => {
    let holdsTemplate = false;
    while (at < text.length && !/[\s,}\]]/.test(text.charAt(at))) {
      if (template()) holdsTemplate = true;
      else if (/[{["':]/.test(text.charAt(at))) throw NO_JSON;
      else at++;
    }
    const value = text.slice(start, at);
    if (value === '') throw NO_JSON;
    if (/^(?:true|false|null)$/.test(value) || (holdsTemplate && !value.replace(/\{\{[^{}]*\}\}/g, ''))) return { start, end: at, kind: 'other' };
    return Number.isNaN(Number(value)) ? { start, end: at, kind: 'text', value, write: JSON.stringify } : { start, end: at, kind: 'number', value: Number(value) };
  };
  /** The members of an object or a list, up to its end. */
  const members = (end: string, depth: number, read: () => void): void => {
    if (depth >= DEEPEST) throw new RangeError('nested too deep');
    at++;
    for (space(); text[at] !== end; space()) {
      read();
      space();
      if (text[at] === ',') at++;
      else if (text[at] !== end) throw NO_JSON;
    }
    at++;
  };
  const part = (depth: number): JsonPart => {
    space();
    const start = at;
    if (text[at] === '"') return { start, kind: 'text', ...quoted(), end: at };
    if (text[at] === '[') {
      const items: JsonPart[] = [];
      members(']', depth, () => items.push(part(depth + 1)));
      return { start, end: at, kind: 'list', items };
    }
    if (text[at] === '{' && text[at + 1] !== '{') {
      const entries: Array<readonly [string, JsonPart]> = [];
      members('}', depth, () => {
        if (text[at] !== '"') throw NO_JSON;
        const name = quoted().value;
        space();
        if (text[at++] !== ':') throw NO_JSON;
        entries.push([name, part(depth + 1)]);
      });
      return { start, end: at, kind: 'row', entries };
    }
    return bare(start);
  };
  const roots: JsonPart[] = [];
  for (space(); at < text.length; space()) {
    // Only an object or a list: a part is always shorter than the text that it is in.
    if (!/^(?:\[|\{(?!\{))/.test(text.slice(at, at + 2))) throw NO_JSON;
    roots.push(part(0));
  }
  return roots;
}

/**
 * The parts of a text that is JSON, or several JSON values one after the other. An expression may
 * stand where JSON has a value. Null for any other text. Throws a RangeError for JSON that is nested too deep.
 */
export function jsonPartsOf(text: string): JsonPart[] | null {
  // An expression at the start is neither an object nor a list.
  if (!/^[\s\uFEFF]*(?:\[|\{(?!\{))/.test(text)) return null;
  // Braces in a string are ordinary text, unless only an expression with quotes in it explains the text.
  for (const wholeTemplates of [false, true]) {
    try {
      return readJson(text, wholeTemplates);
    } catch (e) {
      if (!(e instanceof NoJson)) throw e;
    }
  }
  return null;
}

const NAME = /(?<![A-Za-z0-9_-]|[^\s;"'`]\.)([A-Za-z][A-Za-z0-9_.-]{0,99})(\\{0,16}["'`])?(?:\0\0)?\]?[ \t]{0,32}(=>|:(?!:)|=(?![=~>]))[ \t]{0,32}/g;
const OPENING = /\\{0,16}["'`]/y;
const SCHEME = /(?:bearer|basic|token|digest|api-?key)[ \t]{1,3}/iy;
const WORD = /(?:\[REDACTED\]|[^\s"'`<>&;,}\]])+/y;
const START_OF_WORD = /[^\s"'`<>&;,}\]]{1,128}/y;
const IN_FORM = /[^\s"'`<>&#]+/y;
const REST_OF_LINE = /[^\r\n]+/y;
const HEADER_LINE = /^[ \t]*[A-Za-z][A-Za-z0-9_-]*:/;
const USER_OF_CURL = /\s(?:-u|--user)[ =]?["']?[^\s:"']{1,200}:([^\s"']+)/g;
/** What stands before the first name of a line: blanks, `> ` of a log, the sign of a list. */
const LEAD = /^[ \t<>*-]*$/;
const LONGEST_LEAD = 100;
/** `settings.token` in a program. */
const MEMBER = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/;
/** One word up to the end of the line, or up to a comment. No code of a program. */
const ONLY_WORD = /^[^\s()[\]{}$"'`]+(?:[ \t]+(?:[#;].*)?)?$/;
const PAIR_OF_COOKIE = /[^\s=;]{1,256}=/y;
const ELEMENT = /<((?:[\w-]{1,64}:)?([A-Za-z][\w.-]{0,99}))(\s[^<>]{0,1000})?>/g;
const SECTION = '<![CDATA[';
const NAME_IN_ELEMENT = /\s(?:key|name)[ \t]?=[ \t]?["']([^"'<>]{1,200})["']/i;
/** The brackets around a row, the sign before a row of YAML, and a name or a value in one. */
const IN_ROW = /[{}<]|(?<!=)>|\n[ \t]{0,64}-[ \t]|(?<![\w.-])(?:(key|name|header|fieldName)|value)(\\{0,16}["'`])?[ \t]{0,32}(?:=>|[:=])[ \t]{0,32}(\\{0,16}["'`])?/gi;

const isCookie = (name: string): boolean => /^(?:set[-_]?)?cookies?$/i.test(name);
/** What a cookie says, without the names in it: with `sid={{ x }}` nothing is written out. */
export const withoutNamesOfCookie = (name: string, text: string): string => (isCookie(name) ? text.replace(/(^|;)[^=;]{0,256}=/g, '$1') : text);

/** Where a quoted text ends that `quote` opened: `"`, or `\"` inside another quoted text. The end of a text that was cut off. */
export function endOfQuoted(text: string, from: number, quote: string): number {
  const mark = quote.slice(-1);
  const own = quote.length - 1;
  for (let at = text.indexOf(mark, from); at >= 0; at = text.indexOf(mark, at + 1)) {
    let slashes = 0;
    while (at - slashes > from && text[at - slashes - 1] === '\\') slashes++;
    // Pairs before those of the mark are backslashes of the text: `"it\\"` ends there.
    if (slashes <= own || slashes % (2 * quote.length) === own) return at - Math.min(slashes, own);
  }
  return text.length;
}

/** Three words or more without a digit or a sign: a sentence, not a credential. */
const isProse = (value: string): boolean => {
  const parts = value.trim().split(/\s+/);
  return parts.length > 2 && parts.every((p) => /^\p{L}+[.,;:!?]?$/u.test(p));
};
/** Neither a word nor the code of a program. */
const looksWritten = (value: string): boolean => /\d/.test(value) && /[a-z]/i.test(value) && !/[()[\]{}$]/.test(value);

export type Place = readonly [start: number, end: number];
interface Rules {
  isCredential: (name: string) => boolean;
  /** Whether a value is written out, not a reference to one. */
  isWritten: (value: string, name?: string) => boolean;
}

function readerOf(text: string) {
  const read = (form: RegExp, at: number): string => {
    form.lastIndex = at;
    return form.exec(text)?.[0] ?? '';
  };
  return { read, wordAt: (at: number): string => (looksWritten(read(START_OF_WORD, at)) ? read(WORD, at) : '') };
}

/** `name: value` and `name=value`. */
function placesAfterNames(text: string, { isCredential, isWritten }: Rules): Place[] {
  const isHeaders = text.split('\n').every((l) => HEADER_LINE.test(l) || l.trim() === '');
  const isForm = !/\s/.test(text.trim()) && text.split('&').every((p) => /^[^=:"'{}()]+(?:=|$)/.test(p));
  const { read, wordAt } = readerOf(text);

  const valueAt = (at: number, { name, nameEnd, sign, before, isLine }: { name: string; nameEnd: string | undefined; sign: string; before: string; isLine: boolean }): string => {
    if (sign === '=') {
      const isConstant = /^[A-Z][A-Z0-9_]+$/.test(name);
      if (/\s/.test(text.charAt(at - 1))) {
        // A file of settings, or a program.
        const word = read(START_OF_WORD, at);
        if (isLine && isConstant && !MEMBER.test(word) && ONLY_WORD.test(read(REST_OF_LINE, at))) return read(WORD, at);
        return !isLine && MEMBER.test(word) ? '' : wordAt(at);
      }
      if (isForm || before === '?' || before === '&') {
        const value = read(IN_FORM, at);
        // The place in a list: ?token=next.
        return !isForm && /^token$/i.test(name) && /^[a-z]+$/.test(value) ? '' : value;
      }
      return isConstant ? read(WORD, at) : wordAt(at);
    }
    if (sign !== ':') return '';
    if (nameEnd) return /^\d+$/.test(read(START_OF_WORD, at)) ? read(WORD, at) : wordAt(at);
    // One argument of a command: -H 'X-Api-Key: …'.
    const isArgument = /["'`]/.test(before);
    const line = (): string => (isArgument ? text.slice(at, endOfQuoted(text, at, before)) : read(REST_OF_LINE, at));
    if (isCookie(name)) return read(PAIR_OF_COOKIE, at) && line();
    const isHeader = name.includes('-') || (/^authorization$/i.test(name) && (isArgument || isHeaders));
    if (isArgument ? isHeader : isLine && (isHeader || isHeaders)) {
      const value = line();
      if (isHeader) return isProse(value) ? '' : value;
      if (!/\s/.test(value.trim())) return value;
    }
    const scheme = read(SCHEME, at);
    const word = wordAt(at + scheme.length);
    return word && scheme + word;
  };

  const places: Place[] = [];
  let done = 0;
  const add = (start: number, value: string, name: string): void => {
    if (value === '') return;
    // Also when it is a reference: there is nothing to find in it, and it is not read again for the next name.
    done = start + value.length;
    if (isWritten(withoutNamesOfCookie(name, value), name)) places.push([start, done]);
  };
  // Remembered, so that a text in one line is not searched again for each name.
  const startAfter = (from: number): number => {
    const end = text.indexOf('\n', from);
    return end < 0 ? Infinity : end + 1;
  };
  let line = 0;
  let nextLine = startAfter(0);
  for (const m of text.matchAll(NAME)) {
    const [all, name, nameEnd, sign] = m;
    // The second: it stands inside a value that was found already.
    if (!isCredential(name) || m.index < done) continue;
    for (; nextLine <= m.index; nextLine = startAfter(nextLine)) line = nextLine;
    const at = m.index + all.length;
    const quote = read(OPENING, at);
    if (quote) {
      const value = text.slice(at + quote.length, endOfQuoted(text, at + quote.length, quote));
      // It closes a text, as in `input("Password: ")`: up to the next quotation mark there is no value.
      if (!/^[),;\]}](?:[\s),;\]}.:]*$|[^\r\n]*[\r\n])/.test(value)) add(at + quote.length, value, name);
    } else add(at, valueAt(at, { name, nameEnd, sign, before: text.charAt(m.index - 1), isLine: m.index - line <= LONGEST_LEAD && LEAD.test(text.slice(line, m.index)) }), name);
  }
  return places;
}

/** `<password>…</password>`, `<property name="password">…</property>`, and `<name>password</name><value>…</value>`. */
function placesInElements(text: string, { isCredential, isWritten }: Rules): Place[] {
  const places: Place[] = [];
  /** The name of the row, if it is one of a credential. */
  let nameOfRow: string | undefined;
  ELEMENT.lastIndex = 0;
  for (let m = ELEMENT.exec(text); m; m = ELEMENT.exec(text)) {
    const [, tag, name, attributes = ''] = m;
    if (attributes.endsWith('/')) continue;
    const isSection = text.startsWith(SECTION, ELEMENT.lastIndex);
    const start = ELEMENT.lastIndex + (isSection ? SECTION.length : 0);
    const next = text.indexOf(isSection ? ']]>' : '<', start);
    const end = next < 0 ? text.length : next;
    if (isSection) ELEMENT.lastIndex = end;
    const content = text.slice(start, end);
    const value = content.trim();
    // Without its end it may be the type of a program: `Array<Token>`.
    if (!isSection && !(next < 0 ? /^[^\s(){}[\],;=]+$/.test(value) : text.startsWith(`</${tag}`, end))) continue;
    const isName = /^(?:key|name|header|fieldName)$/i.test(name);
    if (isName) nameOfRow = value.length <= 200 && isCredential(value) ? value : undefined;
    const ofRow = /^(?:value|string)$/i.test(name) ? nameOfRow : undefined;
    if (ofRow) nameOfRow = undefined;
    const named = NAME_IN_ELEMENT.exec(attributes)?.[1];
    const credential = ofRow ?? [name, named].find((n) => n !== undefined && isCredential(n));
    if (credential === undefined) continue;
    const from = start + content.indexOf(value);
    if (isWritten(withoutNamesOfCookie(name, value), credential)) places.push([from, from + value.length]);
  }
  return places;
}

/** `{"name":"X-Api-Key","value":"…"}` in a text that is not JSON as a whole, or was cut off, and the same in YAML. */
function placesInRows(text: string, { isCredential, isWritten }: Rules): Place[] {
  type Row = { name?: string; value?: { start: number; quote: string | undefined; end: number } };
  const { read, wordAt } = readerOf(text);
  const places: Place[] = [];
  const outer: Array<Row | undefined> = [];
  let row: Row | undefined;
  IN_ROW.lastIndex = 0;
  for (let m = IN_ROW.exec(text); m; m = IN_ROW.exec(text)) {
    const [all, isName, , quote] = m;
    if (all === '{' || all === '<') {
      outer.push(row);
      row = undefined;
    } else if (all === '}' || all === '>') row = outer.pop();
    else if (all.startsWith('\n')) row = undefined;
    else {
      const start = IN_ROW.lastIndex;
      const end = quote ? endOfQuoted(text, start, quote) : start;
      IN_ROW.lastIndex = end;
      // Without brackets the next name begins the next row.
      if (!row || (outer.length === 0 && row.name !== undefined && row.value)) row = {};
      if (isName) {
        const name = quote ? text.slice(start, Math.min(end, start + 200)) : read(START_OF_WORD, start);
        if (row.name === undefined || isCredential(name)) row.name = name;
      } else row.value = { start, quote, end };
      if (!row.value || row.name === undefined || !isCredential(row.name)) continue;
      const { value } = row;
      const word = value.quote ? '' : read(START_OF_WORD, value.start);
      const written = value.quote ? text.slice(value.start, value.end) : /^\d+$/.test(word) ? word : MEMBER.test(word) ? '' : wordAt(value.start);
      if (written && isWritten(withoutNamesOfCookie(row.name, written), row.name)) places.push([value.start, value.start + written.length]);
    }
  }
  return places;
}

/** The password in `curl -u user:password`. */
const placesInCommands = (text: string, { isWritten }: Rules): Place[] =>
  /\bcurl\b/.test(text) ? [...text.matchAll(USER_OF_CURL)].filter(([, password]) => isWritten(password)).map((m) => [m.index + m[0].length - m[1].length, m.index + m[0].length] as const) : [];

/** Those that a row or a command gives away, in a text that is read for the rest by other rules. */
export const credentialPlacesInRows = (text: string, isCredential: Rules['isCredential'], isWritten: Rules['isWritten']): Place[] => [placesInRows, placesInCommands].flatMap((find) => find(text, { isCredential, isWritten }));

/** Sorted, and those that lie over each other as one. */
export function joined(places: Place[]): Place[] {
  const result: Array<[number, number]> = [];
  for (const [start, end] of places.sort(([a], [b]) => a - b)) {
    const last = result.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** The text without the characters that nobody sees, which would hide a name, and the place that each other one had (svc-968-09). */
export function withoutInvisible(raw: string): { text: string; placeIn: (at: number) => number } {
  if (raw.search(INVISIBLE) < 0) return { text: raw, placeIn: (at) => at };
  const places = new Uint32Array(raw.length);
  let from = 0;
  let to = 0;
  const keepUpTo = (end: number): void => {
    while (from < end) places[to++] = from++;
  };
  const text = raw.replace(INVISIBLE, (_, at: number) => {
    keepUpTo(at);
    from++;
    return '';
  });
  keepUpTo(raw.length);
  return { text, placeIn: (at) => places[at] };
}

/**
 * The places of the credentials that a name beside them gives away, in a text that is not JSON.
 * Where the text can also be prose or the code of a program, only a value that is neither counts.
 */
export function credentialPlacesIn(raw: string, isCredential: (name: string) => boolean, isLiteral: (value: string, name?: string) => boolean): Place[] {
  const { text: seen, placeIn } = withoutInvisible(raw);
  // The signs of a Japanese or Chinese keyboard, each as long as the other one.
  const visible = seen.replaceAll('＝', '=').replaceAll('：', ':');
  // An expression is no value, and what stands in it is no name. `${ }` is one in a program or a command.
  const text = visible.replace(/\{\{[^{}]*\}\}|\$\{[^{}]*\}/g, (t) => '\0'.repeat(t.length)).replace(/%5([BD])/gi, (_, c: string) => (c.toUpperCase() === 'B' ? '\0\0[' : '\0\0]'));
  // `$API_KEY` in a command is a reference too.
  const rules: Rules = { isCredential, isWritten: (value, name) => isLiteral(value.replaceAll('\0', '').replace(/(?:^|\s)\$[A-Z_][A-Z0-9_]*$/, ''), name) };
  const places = [placesAfterNames, placesInElements, placesInRows, placesInCommands].flatMap((find) => find(text, rules));
  return joined(places).map(([start, end]) => [placeIn(start), placeIn(end - 1) + 1]);
}
