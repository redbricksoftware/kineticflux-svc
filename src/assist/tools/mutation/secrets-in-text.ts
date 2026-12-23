/**
 * Names with values in a text: JSON, headers, a form body, a command line (svc-955-01).
 *
 * Only finds them. Whether a value is a credential is decided by `config-secrets.ts`. Every step is
 * linear in the length of the text, because it is applied to what a vendor or a webhook sends.
 */

/** A value in a JSON text, with its place. Text without quotes is one too, `{{ }}` and `true` are `other`. */
export type JsonPart = { start: number; end: number } & (
  { kind: 'text'; value: string } | { kind: 'number'; value: number } | { kind: 'other' } | { kind: 'list'; items: JsonPart[] } | { kind: 'row'; entries: ReadonlyArray<readonly [name: string, part: JsonPart]> }
);

const DEEPEST = 64;
class NoJson extends Error {}

function readJson(text: string, wholeTemplates: boolean): JsonPart[] {
  let at = 0;
  const space = (): void => {
    while (/[\s\uFEFF]/.test(text.charAt(at))) at++;
  };
  const template = (): boolean => {
    if (!text.startsWith('{{', at)) return false;
    const end = text.indexOf('}}', at);
    if (end < 0) throw new NoJson();
    at = end + 2;
    return true;
  };
  const quoted = (): string => {
    const start = at++;
    while (text[at] !== '"') {
      if (at >= text.length) throw new NoJson();
      if (wholeTemplates && template()) continue;
      at += text[at] === '\\' ? 2 : 1;
    }
    at++;
    try {
      return JSON.parse(text.slice(start, at)) as string;
    } catch {
      // A line break inside, or quotes inside an expression.
      return text.slice(start + 1, at - 1);
    }
  };
  const bare = (start: number): JsonPart => {
    let holdsTemplate = false;
    while (at < text.length && !/[\s,}\]]/.test(text.charAt(at))) {
      if (template()) holdsTemplate = true;
      else if (/[{["':]/.test(text.charAt(at))) throw new NoJson();
      else at++;
    }
    const value = text.slice(start, at);
    if (value === '') throw new NoJson();
    if (/^(?:true|false|null)$/.test(value) || (holdsTemplate && !value.replace(/\{\{[^{}]*\}\}/g, ''))) return { start, end: at, kind: 'other' };
    return Number.isNaN(Number(value)) ? { start, end: at, kind: 'text', value } : { start, end: at, kind: 'number', value: Number(value) };
  };
  /** The members of an object or a list, up to its end. */
  const members = (end: string, depth: number, read: () => void): void => {
    if (depth >= DEEPEST) throw new RangeError('nested too deep');
    at++;
    for (space(); text[at] !== end; space()) {
      read();
      space();
      if (text[at] === ',') at++;
      else if (text[at] !== end) throw new NoJson();
    }
    at++;
  };
  const part = (depth: number): JsonPart => {
    space();
    const start = at;
    if (text[at] === '"') return { start, kind: 'text', value: quoted(), end: at };
    if (text[at] === '[') {
      const items: JsonPart[] = [];
      members(']', depth, () => items.push(part(depth + 1)));
      return { start, end: at, kind: 'list', items };
    }
    if (text[at] === '{' && text[at + 1] !== '{') {
      const entries: Array<readonly [string, JsonPart]> = [];
      members('}', depth, () => {
        if (text[at] !== '"') throw new NoJson();
        const name = quoted();
        space();
        if (text[at++] !== ':') throw new NoJson();
        entries.push([name, part(depth + 1)]);
      });
      return { start, end: at, kind: 'row', entries };
    }
    return bare(start);
  };
  const roots: JsonPart[] = [];
  for (space(); at < text.length; space()) {
    if (!/[{[]/.test(text.charAt(at))) throw new NoJson();
    roots.push(part(0));
  }
  return roots;
}

/**
 * The parts of a text that is JSON, or several JSON values one after the other. An expression may
 * stand where JSON has a value. Null for any other text. Throws a RangeError for JSON that is nested too deep.
 */
export function jsonPartsOf(text: string): JsonPart[] | null {
  if (!/^[\s\uFEFF]*[{[]/.test(text)) return null;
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

const NAME = /(?<![A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9_.-]{0,99})(\\{0,16}["'`])?(?:\0\0)?\]?[ \t]{0,3}(=>|:(?!:)|=(?![=~>]))[ \t]{0,3}/g;
const OPENING = /\\{0,16}["'`]/y;
const SCHEME = /(?:bearer|basic|token|digest|api-?key)[ \t]{1,3}/iy;
const WORD = /(?:\[REDACTED\]|[^\s"'`<>&;,}\]])+/y;
const START_OF_WORD = /[^\s"'`<>&;,}\]]{1,256}/y;
const IN_FORM = /[^\s"'`<>&#]+/y;
const REST_OF_LINE = /[^\r\n]+/y;
const HEADER_LINE = /^[ \t]*[A-Za-z][A-Za-z0-9_-]*:/;
const LINE_START = /(?:^|\n)[ \t<>*-]*$/;
const USER_OF_CURL = /\s(?:-u|--user)[ =]?["']?[^\s:"']{1,200}:([^\s"']+)/g;

/** Where a quoted text ends that `quote` opened: `"`, or `\"` inside another quoted text. The end of a text that was cut off. */
function endOfQuoted(text: string, from: number, quote: string): number {
  const mark = quote.slice(-1);
  for (let at = text.indexOf(mark, from); at >= 0; at = text.indexOf(mark, at + 1)) {
    let slashes = 0;
    while (at - slashes > from && text[at - slashes - 1] === '\\') slashes++;
    if (slashes < quote.length) return at - slashes;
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

/**
 * The places of the credentials that a name before them gives away, in a text that is not JSON.
 * Where the text can also be prose or the code of a program, only a value that is neither counts.
 */
export function credentialPlacesIn(raw: string, isCredential: (name: string) => boolean, isLiteral: (value: string) => boolean): Array<readonly [start: number, end: number]> {
  // An expression is no value, and what stands in it is no name. `${ }` is one in a program or a command.
  const text = raw.replace(/\{\{[^{}]*\}\}|\$\{[^{}]*\}/g, (t) => '\0'.repeat(t.length)).replace(/%5([BD])/gi, (_, c: string) => (c.toUpperCase() === 'B' ? '\0\0[' : '\0\0]'));
  const isHeaders = text.split('\n').every((l) => HEADER_LINE.test(l) || l.trim() === '');
  const isForm = !/\s/.test(text.trim()) && text.split('&').every((p) => /^\s*[^=:"'{}()]+(?:=|\s*$)/.test(p));
  const read = (form: RegExp, at: number): string => {
    form.lastIndex = at;
    return form.exec(text)?.[0] ?? '';
  };
  const wordAt = (at: number): string => (looksWritten(read(START_OF_WORD, at)) ? read(WORD, at) : '');

  const valueAt = (at: number, { name, nameEnd, sign, before, isLine }: { name: string; nameEnd: string | undefined; sign: string; before: string; isLine: boolean }): string => {
    if (sign === '=') {
      if (/\s/.test(text.charAt(at - 1))) return '';
      if (isForm || before === '?' || before === '&') return read(IN_FORM, at);
      return /^[A-Z][A-Z0-9_]+$/.test(name) ? read(WORD, at) : wordAt(at);
    }
    if (sign !== ':') return '';
    if (nameEnd) return /^\d+$/.test(read(START_OF_WORD, at)) ? read(WORD, at) : wordAt(at);
    // One argument of a command: -H 'X-Api-Key: …'.
    const isArgument = /["'`]/.test(before);
    const isHeader = name.includes('-') || /^authorization$/i.test(name);
    if (isArgument ? isHeader : isLine && (isHeaders || name.includes('-'))) {
      const value = isArgument ? text.slice(at, endOfQuoted(text, at, before)) : read(REST_OF_LINE, at);
      return isProse(value) ? '' : value;
    }
    const scheme = read(SCHEME, at);
    const word = wordAt(at + scheme.length);
    return word && scheme + word;
  };

  const places: Array<readonly [number, number]> = [];
  let done = 0;
  const add = (start: number, value: string): void => {
    if (value === '' || !isLiteral(value.replaceAll('\0', ''))) return;
    done = start + value.length;
    places.push([start, done]);
  };
  for (const m of text.matchAll(NAME)) {
    const [all, name, nameEnd, sign] = m;
    // The second: it stands inside a value that was found already.
    if (!isCredential(name) || m.index < done) continue;
    const at = m.index + all.length;
    const quote = read(OPENING, at);
    if (quote) add(at + quote.length, text.slice(at + quote.length, endOfQuoted(text, at + quote.length, quote)));
    else add(at, valueAt(at, { name, nameEnd, sign, before: text.charAt(m.index - 1), isLine: LINE_START.test(text.slice(Math.max(0, m.index - 20), m.index)) }));
  }
  if (!/\bcurl\b/.test(text)) return places;
  const users = [...text.matchAll(USER_OF_CURL)]
    .filter(([, password]) => isLiteral(password.replaceAll('\0', '')))
    .map((m) => [m.index + m[0].length - m[1].length, m.index + m[0].length] as const)
    .filter(([start, end]) => !places.some((p) => p[0] < end && start < p[1]));
  return [...places, ...users].sort(([a], [b]) => a - b);
}
