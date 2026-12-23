import { INVISIBLE } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { HIDDEN, hideInText, isCredential, isHarmless, isOpaque, type Kind, kindOf, lastWord, NAME_FIELDS, SETTINGS, VALUE_FIELDS } from './credentialWords.js';

/**
 * Hides the credentials that only the structure of a text gives away: `[{ "header": "X-Api-Key", "val": … }]`,
 * `{ "secrets": { "crm": … } }`, `["X-Api-Key", …]` (svc-1019-01).
 *
 * It takes no text for JSON or not: it finds what looks like it anywhere, in prose, behind `data:`, in a
 * command, in a text inside of JSON, whole or broken off, with comments, single quotes, names without quotes and
 * expressions. It goes through the text once, never back, and writes nothing anew: what it does not hide stays as it was.
 *
 * Where a text can be read in two ways, the rule is to lose no name: a name holds until the next comma.
 */
export function hideInStructure(text: string, end: number, ahead: { left: number }): string {
  return new Reader(text, end, ahead).read();
}

/** Containers in each other, and texts in each other. What is deeper is hidden. */
const MAX_OPEN = 100;
const MAX_LEVELS = 12;
const LONGEST_NAME = 300;
const LONGEST_EXPRESSION = 500;

interface Place {
  start: number;
  /** Not known as long as the container is open. */
  end: number;
  by: string;
}

/** How a quotation mark is written: `"`, or `\"` in a text in a text, or `\u0022`. */
interface Quote {
  raw: string;
  mark: string;
  slashes: number;
  isCode: boolean;
}

interface Token {
  start: number;
  after: number;
  /** Without the quotes. */
  from: number;
  to: number;
  quote: Quote | null;
  isExpression: boolean;
  hasBracket: boolean;
  hasSlash: boolean;
}

class Container {
  /** Of the name that is before this value. */
  kind: Kind = null;
  name = '';
  quote = '';
  /** What the fields of a row say about its value. */
  named: Kind = null;
  /** Values that are to be hidden if they are. */
  values: Array<{ place: Place; isHarmlessFor: (kind: Kind) => boolean }> = [];
  /** Values behind the name of a credential in a list. */
  pairs: Place[] = [];
  mayBePairs = true;
  items = 0;
  isNewItem = true;
  before = '';

  constructor(
    readonly closes: string,
    /** In `auth: { … }`: only the way to sign in may be seen. */
    readonly isSettings: boolean,
    /** Its own place in the container around it. */
    readonly place: Place | null,
  ) {}

  get isUndecided(): boolean {
    return this.values.length > 0 && this.named === null;
  }
}

const isBlank = (code: number): boolean => code <= 32 || code === 0xa0 || code === 0xad || (code >= 0x2000 && code <= 0x206f && code !== 0x2010 && !(code >= 0x2012 && code <= 0x2027) && !(code >= 0x2030 && code <= 0x205e)) || code === 0xfeff;
const isWordCharacter = (char: string | undefined): boolean => char !== undefined && char !== ' ' && char !== '"' && char !== '{' && /[\p{L}\p{N}_$]/u.test(char);

const SLASH = 92;
/** Ends a word that has no quotes. */
const ENDS_WORD = new Set([...',:{}[]"`=\\'].map((c) => c.charCodeAt(0)));
/** A name with quotes and a colon, where no container was opened: a text that lacks its beginning. */
const FIRST_NAME = /\\{0,15}(["'`])[\w .-]{1,100}\\{0,15}\1\s{0,20}:/y;
const NAME_BEFORE = /([\w$.-]{1,100})(?:\\{0,15}["'`])?\s{0,20}(?:=>?|:)\s{0,20}(?:\\{0,15}["'`])?$/;
const LOOKS_LIKE_A_ROW = /^\{\{\s*(?:\\*["'`][^"'`]*["'`]|[\w$-]+)\s*:/;

class Reader {
  private readonly places: Place[] = [];
  /** Of what is behind the cut, for texts within texts too: each of them is read again for what is in it. */
  private left: number;
  /** It was used up before the end of the text. */
  private isCutOff = false;
  private starEnd = { from: -1, at: -1 };

  constructor(
    private readonly text: string,
    /** What is behind it is not shown. It is read for the names of values that are. */
    private readonly cut: number,
    private readonly ahead: { left: number },
  ) {
    this.left = ahead.left;
  }

  read(): string {
    const { cut, ahead } = this;
    const stopped = this.scan(0, this.text.length, 0, 0);
    ahead.left = Math.max(0, Math.min(this.left, ahead.left - Math.max(0, stopped - cut)));
    this.places.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = '';
    let from = 0;
    for (const { start, end, by } of this.places) {
      if (start >= this.cut) break;
      if (start < from) continue;
      out += this.text.substring(from, start) + by;
      from = end;
    }
    return out + this.text.substring(from, this.cut);
  }

  private hide(start: number, end: number, by = HIDDEN): void {
    if (start < this.cut) this.places.push({ start, end, by });
  }

  /** `slashes`: before each quotation mark around this text. Gives back where it stopped. */
  private scan(from: number, end: number, level: number, slashes: number): number {
    const { text, cut } = this;
    const to = Math.min(end, cut + this.left);
    this.isCutOff ||= to < end;
    const open: Container[] = [];
    let proseFrom = from;
    let i = from;
    while (i < to) {
      const around = open.at(-1);
      if (i >= cut && !open.some((c) => c.isUndecided)) break;
      const char = text[i];
      if (!around) {
        if (char === '{' || char === '[') {
          const afterExpression = this.expressionEnd(i, to);
          if (afterExpression > 0) {
            i = afterExpression;
            continue;
          }
          this.prose(proseFrom, i, level, slashes);
          const name = this.nameBefore(i, from);
          i = this.openContainer(open, i, to, kindOf(name), name);
          proseFrom = i;
        } else if ((char === '"' || char === "'" || char === '`' || char === '\\') && this.isFirstName(i)) {
          this.prose(proseFrom, i, level, slashes);
          open.push(new Container('}', false, null));
        } else i++;
        continue;
      }
      const next = this.blankEnd(i, to);
      if (next > i) i = next;
      else if (char === ',') {
        around.kind = null;
        around.name = around.quote = '';
        around.isNewItem = true;
        i++;
      } else if (char === '}' || char === ']') {
        i++;
        this.close(open, char, i);
        if (open.length === 0) proseFrom = i;
      } else if (this.commentEnd(i, to) > 0) {
        const after = this.commentEnd(i, to);
        if (level < MAX_LEVELS) this.scan(i + 2, after, level + 1, slashes);
        i = after;
      } else if ((char === '{' || char === '[') && this.expressionEnd(i, to) < 0) {
        i = this.openContainer(open, i, to, around.kind, around.name);
      } else {
        const token = this.tokenAt(i, to);
        i = this.token(around, token, to, level);
      }
    }
    if (open.length === 0) this.prose(proseFrom, to, level, slashes);
    // Nobody has looked whether the rest names what is still open.
    const isCutOff = this.isCutOff && to >= cut;
    while (open.length > 0) this.finish(open.pop()!, to, false, isCutOff);
    return i;
  }

  /** The text beside the containers, without the escapes in it: `\npassword is` has a word `npassword` in it otherwise. */
  private prose(from: number, to: number, level: number, slashes: number): void {
    const end = Math.min(to, this.cut);
    if (from >= end) return;
    const raw = this.text.substring(from, end);
    if (!raw.includes('\\')) return;
    const step = 2 * (slashes + 1);
    const plain = raw.replace(/(?<!\\)(\\+)(u[0-9a-f]{4}|[^\\]|$)/gi, (_, run: string, char: string) => '\\'.repeat(Math.floor(run.length / step)) + (run.length % step === 0 ? char : unescaped(char)));
    const hidden = hideInText(plain);
    if (hidden === plain) return;
    let by = hidden;
    // Not of the outermost text, where a backslash is only a backslash.
    if (level > 0) for (let n = step; n > 1; n /= 2) by = JSON.stringify(by).replace(/^"|"$/g, '');
    this.hide(from, end, by);
  }

  private openContainer(open: Container[], i: number, to: number, kind: Kind, name: string): number {
    const { text } = this;
    const around = open.at(-1);
    const closes = text[i] === '{' ? '}' : ']';
    const isSettings = kind !== null && SETTINGS.has(lastWord(name));
    const before = around?.closes === ']' ? this.item(around, '') : null;
    const quote = around?.quote ?? '';
    const by = quote + HIDDEN + quote;
    if ((kind && !isSettings) || before?.isArgument || open.length >= MAX_OPEN) {
      const end = this.containerEnd(i, to);
      this.hide(i, end, by);
      return end;
    }
    const place = this.valuePlace(around, { start: i, end: -1, by }, before?.kind ?? null, () => false);
    open.push(new Container(closes, isSettings || (around?.isSettings ?? false), place));
    return i + 1;
  }

  /** What is behind the container at `i`, of which nothing is shown. */
  private containerEnd(i: number, to: number): number {
    let depth = 0;
    while (i < to) {
      const char = this.text[i];
      const comment = this.commentEnd(i, to);
      if (comment > 0) i = comment;
      else if (char === '{' || char === '[') {
        const end = this.expressionEnd(i, to);
        if (end < 0) depth++;
        i = end < 0 ? i + 1 : end;
      } else if (char === '}' || char === ']') {
        i++;
        if (--depth === 0) return i;
      } else {
        const quote = this.quoteAt(i);
        i = quote ? this.stringAt(i, quote, to).after : i + 1;
      }
    }
    return to;
  }

  private close(open: Container[], char: string, end: number): void {
    // One that closes nothing is left alone. One of an outer container closes those in it.
    if (!open.some((c) => c.closes === char)) return;
    for (;;) {
      const container = open.pop()!;
      this.finish(container, end, true, false);
      if (container.closes === char) return;
    }
  }

  private finish(container: Container, end: number, isClosed: boolean, isCutOff: boolean): void {
    if (container.place) container.place.end = end;
    const kind = container.named;
    if (kind || isCutOff) for (const { place, isHarmlessFor } of container.values) if (!isHarmlessFor(kind ?? 'password')) this.hide(place.start, place.end < 0 ? end : place.end, place.by);
    if (container.mayBePairs && (container.items % 2 === 0 || !isClosed)) for (const { start, end: at, by } of container.pairs) this.hide(start, at < 0 ? end : at, by);
  }

  /** What follows the item of a list that comes now. */
  private item(list: Container, plain: string): { kind: Kind; isArgument: boolean } {
    if (!list.isNewItem) {
      list.mayBePairs = false;
      return { kind: null, isArgument: false };
    }
    const { before } = list;
    const isSecond = list.items++ % 2 === 1;
    list.isNewItem = false;
    list.before = plain;
    if (!isSecond && !/^[\w-]{1,100}$/.test(plain)) list.mayBePairs = false;
    const kind = before && kindOf(before);
    if (!kind) return { kind: null, isArgument: false };
    return { kind: isSecond && list.mayBePairs ? kind : null, isArgument: /^--?[a-z][\w-]*$/i.test(before) && !plain.startsWith('-') };
  }

  /** Remembers a value that may turn out to be a credential. */
  private valuePlace(around: Container | undefined, place: Place, pairKind: Kind, isHarmlessFor: (kind: Kind) => boolean): Place | null {
    if (!around || place.start >= this.cut) return null;
    if (around.closes === '}' && VALUE_FIELDS.has(around.name.toLowerCase())) around.values.push({ place, isHarmlessFor });
    else if (pairKind && !isHarmlessFor(pairKind)) around.pairs.push(place);
    else return null;
    return place;
  }

  private token(around: Container, token: Token, to: number, level: number): number {
    const { text } = this;
    const { from, to: end, quote, after } = token;
    const plain = (): string => (end - from > LONGEST_NAME * 2 ? text.substring(end - LONGEST_NAME, end) : text.substring(from, end)).replace(/(?<!\\)\\+(u[0-9a-f]{4}|.?)/gis, (_, char: string) => unescaped(char)).replace(INVISIBLE, '');

    const next = this.skipped(after, to);
    const isName = (text[next] === ':' && (quote !== null || !text.startsWith('//', next + 1))) || (text[next] === '=' && text[next + 1] !== '=');
    if (isName && !token.isExpression) {
      // A quotation mark in it was one too many: the name is what stands behind it.
      const parts = plain().split(/["'`]/);
      const name = parts.findLast((part) => part.trim())?.trim() ?? '';
      around.kind = kindOf(name) ?? around.kind;
      around.name = name;
      around.quote = quote?.raw ?? '';
      if (around.closes === ']') around.mayBePairs = false;
      if (isOpaque(name)) this.hide(from, end);
      return next + (text[next + 1] === '>' ? 2 : 1);
    }

    const value = end - from > LONGEST_NAME * 2 ? null : token.isExpression ? text.substring(from, end) : plain();
    const isNumber = quote === null && value !== null && /^[-+]?\d[\d.e+-]*$/i.test(value);
    const isHarmlessFor = (kind: Kind): boolean => {
      if (value === null) return false;
      if (isNumber) return isHarmless(kind, Number(value));
      return quote || token.isExpression ? isHarmless(kind, value.trim()) : !isCredential(kind, value, around.closes === '}');
    };
    const { kind: pairKind, isArgument } = around.closes === ']' ? this.item(around, value ?? '') : { kind: null, isArgument: false };
    // First, for the name of the field `key` is one of a credential itself. A name that is broken off may be one.
    if (around.closes === '}' && NAME_FIELDS.includes(around.name.toLowerCase()) && value !== null) around.named ??= kindOf(value) ?? (quote && after === end ? 'other' : null);
    const kind = around.kind ?? (isArgument ? 'other' : null) ?? (around.isSettings && !isNumber ? 'other' : null);
    const by = quote ? HIDDEN : around.quote + HIDDEN + around.quote;
    if (kind && !isHarmlessFor(kind)) {
      this.hide(from, end, by);
      return after;
    }
    this.valuePlace(around, { start: from, end, by }, pairKind, isHarmlessFor);
    if (quote && from < this.cut && (token.hasBracket || token.hasSlash)) {
      if (level < MAX_LEVELS) this.scan(from, end, level + 1, quote.slashes);
      else this.hide(from, end);
    }
    return after;
  }

  private tokenAt(i: number, to: number): Token {
    // `b'…'` and `u'…'` are texts of Python.
    const from = 'bruBRU'.includes(this.text[i]) && !isWordCharacter(this.text[i - 1]) ? i + 1 : i;
    const quote = this.quoteAt(from);
    if (quote) {
      const string = this.stringAt(from, quote, to);
      this.left = Math.max(0, this.left - Math.max(0, string.after - Math.max(i, this.cut)));
      return string;
    }
    const { text } = this;
    const expression = this.expressionEnd(i, to);
    if (expression > 0) return { start: i, after: expression, from: i, to: expression, quote: null, isExpression: true, hasBracket: false, hasSlash: false };
    let end = i + 1;
    if (text.charCodeAt(i) === SLASH) while (end < to && text.charCodeAt(end) === SLASH) end++;
    else while (end < to && !ENDS_WORD.has(text.charCodeAt(end)) && !isBlank(text.charCodeAt(end))) end++;
    return { start: i, after: end, from: i, to: end, quote: null, isExpression: false, hasBracket: false, hasSlash: false };
  }

  private stringAt(i: number, quote: Quote, to: number): Token {
    const { text } = this;
    const from = Math.min(to, i + quote.raw.length);
    const found = { start: i, from, quote, isExpression: false, hasBracket: false, hasSlash: false };
    const mark = quote.mark.charCodeAt(0);
    let j = from;
    while (j < to) {
      const code = text.charCodeAt(j);
      let slashes = 0;
      if (code === SLASH) {
        const start = j;
        while (j < to && text.charCodeAt(j) === SLASH) j++;
        slashes = j - start;
        found.hasSlash = true;
        if (quote.isCode) {
          const after = start + quote.raw.length;
          if (slashes === quote.slashes && after <= to && text.startsWith(quote.raw, start) && this.endsString(after, to)) return { ...found, to: start, after };
          continue;
        }
      } else if (code === 123 || code === 91) {
        const expression = this.expressionEnd(j, to);
        if (expression > 0) {
          j = expression;
          continue;
        }
        found.hasBracket = true;
      }
      if (j < to && text.charCodeAt(j) === mark && !quote.isCode) {
        if (slashes % (2 * (quote.slashes + 1)) === quote.slashes && this.endsString(j + 1, to)) return { ...found, to: j - quote.slashes, after: j + 1 };
        j++;
      } else if (code !== SLASH) j++;
    }
    return { ...found, to, after: to };
  }

  /** Whether a quotation mark before `i` ends a text. Many a template forgets to escape those within one. */
  private endsString(i: number, to: number): boolean {
    const { text } = this;
    const next = this.blankEnd(i, to);
    if (next >= to) return true;
    const char = text[next];
    if (',:}]);+='.includes(char)) return true;
    if (char === '/') return text[next + 1] === '/' || text[next + 1] === '*';
    if (char === '{') return text[next + 1] === '{' || text[next + 1] === '%';
    if (next === i) return false;
    if (char === '"' || char === "'" || char === '`') return true;
    for (let j = i; j < next; j++) if (text[j] === '\n' || (text[j] === '\\' && text[j + 1] === 'n')) return true;
    return false;
  }

  private quoteAt(i: number): Quote | null {
    const { text } = this;
    let j = i;
    while (text.charCodeAt(j) === SLASH) j++;
    const slashes = j - i;
    const char = text[j];
    if (char === '"') return { raw: text.substring(i, j + 1), mark: char, slashes, isCode: false };
    if (char === "'" || char === '`') {
      // The one in `don't` is none.
      const isInWord = slashes === 0 && isWordCharacter(text[i - 1]) && !(/[bru]/i.test(text[i - 1]) && !isWordCharacter(text[i - 2]));
      return isInWord ? null : { raw: text.substring(i, j + 1), mark: char, slashes, isCode: false };
    }
    if (slashes > 0 && char === 'u' && /^u00(?:22|27|60)$/.test(text.substring(j, j + 5))) return { raw: text.substring(i, j + 5), mark: unescaped(text.substring(j, j + 5)), slashes, isCode: true };
    return null;
  }

  /** Behind the expression at `i`, or -1. A text in it can hold any character, and is not the end of the text around it. */
  private expressionEnd(i: number, to: number): number {
    const { text } = this;
    const second = text[i + 1];
    if (text[i] !== '{' || (second !== '{' && second !== '%')) return -1;
    const isTriple = second === '{' && text[i + 2] === '{';
    const closes = second === '%' ? '%}' : isTriple ? '}}}' : '}}';
    const end = Math.min(to, i + LONGEST_EXPRESSION);
    for (let j = i + closes.length; j < end; j++) {
      const char = text[j];
      if (char === '{') return -1;
      if (char === closes[0] && text.startsWith(closes, j)) return j + closes.length <= to && !LOOKS_LIKE_A_ROW.test(text.substring(i, j)) ? j + closes.length : -1;
      if (char === '}') return -1;
      if (char === '"' || char === "'") {
        // One that ends a text around the expression is none of the expression.
        if (isWordCharacter(text[j - 1])) return -1;
        let k = j + 1;
        while (k < end && text[k] !== char && text[k] !== '{') k++;
        if (text[k] !== char || /^\s*[,:]/.test(text.substring(j + 1, k)) || !/^[\s)\],|}%=!]/.test(text[k + 1] ?? '')) return -1;
        j = k;
      }
    }
    return -1;
  }

  /** Blanks, also those that are written as `\n` in a text in a text. */
  private blankEnd(i: number, to: number): number {
    const { text } = this;
    while (i < to) {
      const code = text.charCodeAt(i);
      if (isBlank(code)) i++;
      else if (code === SLASH) {
        let j = i;
        while (j < to && text.charCodeAt(j) === SLASH) j++;
        if (j >= to || !'nrtf'.includes(text[j])) return i;
        i = j + 1;
      } else return i;
    }
    return i;
  }

  private commentEnd(i: number, to: number): number {
    const { text } = this;
    if (text[i] !== '/' || text[i - 1] === ':') return -1;
    if (text[i + 1] === '*') {
      if (i + 2 < this.starEnd.from || i + 2 > this.starEnd.at) this.starEnd = { from: i + 2, at: text.indexOf('*/', i + 2) };
      const { at } = this.starEnd;
      if (at < 0) this.starEnd.at = text.length;
      return at < 0 || at + 2 > to ? -1 : at + 2;
    }
    if (text[i + 1] !== '/') return -1;
    let j = i + 2;
    while (j < to && text[j] !== '\n' && !(text[j] === '\\' && text[j + 1] === 'n')) j++;
    return j;
  }

  private skipped(i: number, to: number): number {
    for (;;) {
      i = this.blankEnd(i, to);
      const end = this.commentEnd(i, to);
      if (end < 0) return i;
      i = end;
    }
  }

  private isFirstName(i: number): boolean {
    if (this.text[i - 1] === '\\') return false;
    FIRST_NAME.lastIndex = i;
    return FIRST_NAME.test(this.text);
  }

  /** `secrets = {`, `"secrets": {` */
  private nameBefore(i: number, from: number): string {
    let j = i - 1;
    while (j >= from && i - j < 40 && /[\s"'`\\]/.test(this.text[j])) j--;
    if (j < from || !':=>'.includes(this.text[j])) return '';
    return NAME_BEFORE.exec(this.text.substring(Math.max(from, i - 200), i))?.[1] ?? '';
  }
}

/** The character that `n`, `u0022` or `"` stands for behind a backslash. */
function unescaped(code: string): string {
  if (code.length === 5) return String.fromCharCode(parseInt(code.substring(1), 16));
  return { n: '\n', r: '\r', t: '\t', f: ' ', b: ' ' }[code] ?? code;
}

/** Of what is shown, 12,000 characters at most, and of the names behind it. */
const MAX_DECODED = 100_000;
/** Brackets, colons and commas that are written as codes, as nobody does it who has nothing to hide. */
export function withPlainBrackets(text: string): string {
  if (!text.includes('\\u00')) return text;
  // eslint-disable-next-line no-restricted-syntax -- the rest is put behind it again
  return text.substring(0, MAX_DECODED).replace(/(?<!\\)\\+(u00(?:5b|5d|7b|7d|3a|2c))/gi, (_, code: string) => unescaped(code)) + text.substring(MAX_DECODED);
}
