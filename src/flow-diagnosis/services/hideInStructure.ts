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
 * Where a text can be read in two ways, the rule is to lose no name: a name holds until the next comma. One mark that
 * is missing or too many must not show a credential either: two texts without a mark between them are read as a name and
 * its value, and what only a mistake can have separated from its name is hidden once there is one (`suspects`).
 */
export function hideInStructure(text: string, end: number, ahead: { left: number }): string {
  return new Reader(text, end, ahead).read();
}

/** Marks that some keyboards write in place of those of JSON. One character for one, so that every place stays where it was. */
const OTHER_MARKS: Record<string, string> = { '：': ':', '＝': '=', '，': ',', '“': '"', '”': '"', '„': '"', '＂': '"', '｛': '{', '｝': '}', '［': '[', '］': ']' };
const withUsualMarks = (text: string): string => (/[“”„：，＝＂｛｝［］]/.test(text) ? text.replace(/[“”„：，＝＂｛｝［］]/g, (mark) => OTHER_MARKS[mark]) : text);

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
  /** Holds a quotation mark like its own that was not escaped. */
  hasQuote: boolean;
}

type IsHarmless = (kind: Kind) => boolean;

class Container {
  /** Of the name that is before this value. */
  kind: Kind = null;
  name = '';
  quote = '';
  /** What the fields of a row say about its value. */
  named: Kind = null;
  /** Values that are to be hidden if they are. */
  values: Array<{ place: Place; isHarmlessFor: IsHarmless }> = [];
  /** Values behind the name of a credential in a list. */
  pairs: Place[] = [];
  mayBePairs = true;
  items = 0;
  isNewItem = true;
  before = '';
  /** The colon was there, but not yet a value. */
  isPending = false;
  /** Of the last name, for a value that has none. */
  lastKind: Kind = null;
  /** Of a name that had no bracket behind it: it holds for all that follows. */
  held: Kind = null;
  /** The text before this one that was no name, and whether there was no mark since then. */
  last = '';
  isNextToLast = false;
  isLastQuoted = false;
  holdsNames: boolean;
  /** What another value says about the others, should there be a mistake in the text. */
  mayBeNamed: Kind = null;
  others: Array<{ place: Place; isHarmlessFor: IsHarmless }> = [];
  isBehindSettings = false;

  constructor(
    readonly closes: string,
    /** In `auth: { … }`: only the way to sign in may be seen. */
    readonly isSettings: boolean,
    /** Its own place in the container around it. */
    readonly place: Place | null,
    /** Its opening bracket was not seen. */
    readonly isGuessed = false,
  ) {
    this.holdsNames = closes === '}';
  }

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
/** The same for a list: the name of a credential, and then another text. */
const FIRST_ITEM = /\\{0,15}(["'])([\w .-]{1,100})\\{0,15}\1\s{0,20}(?:([{[])|,\s{0,20}\S|\\{0,15}["'])/y;
/** `X-Api-Key","val":`: the end of a first text that lost its beginning, and what follows it. */
const TORN_FIRST = /^([^"'`\\{}[\]]{1,300})\\{0,15}["'`]\s{0,20},\s{0,20}(?=\\{0,15}(["'`])([\w .-]{1,100}\\{0,15}\2\s{0,20}:)?)/;
/** `X-Api-Key','val`: one that begins with one kind of quotation mark and ends with another. */
const IS_TWO_TEXTS = /^[\w .-]{1,100}\\*["'`]\s*[,:]/;
const IS_NAME = /^[\w .-]{1,100}$/;
/** Of the name of a header or a field, and not of words about a credential. */
const oneWordKind = (text: string): Kind => (/\s/.test(text.trim()) ? null : nameKind(text));
const isNameField = (name: string): boolean => NAME_FIELDS.includes(name.toLowerCase());
/** Without what a mistake left at its ends. */
const bare = (name: string): string => name.replace(/^[^\w-]+|[^\w-]+$/g, '');
const nameKind = (text: string): Kind => {
  const name = text.length > LONGEST_NAME ? '' : bare(text);
  return IS_NAME.test(name) ? kindOf(name) : null;
};
const NAME_BEFORE = /([\w$.-]{1,100})(?:\\{0,15}["'`])?\s{0,20}(?:=>?|:)\s{0,20}(?:\\{0,15}["'`])?$/;
const LOOKS_LIKE_A_ROW = /^\{\{\s*(?:\\*["'`][^"'`]*["'`]|[\w$-]+)\s*:/;

class Reader {
  private readonly places: Place[] = [];
  /** Of what is behind the cut, for texts within texts too: each of them is read again for what is in it. */
  private left: number;
  /** It was used up before the end of the text. */
  private isCutOff = false;
  private starEnd = { from: -1, at: -1 };
  private lineEnd = { from: -1, at: -1 };
  /** A mark is missing somewhere, or one too many. */
  private isBroken = false;
  /** Hidden if the text is broken. */
  private readonly suspects: Place[] = [];
  /** Of a row that was closed before its value came, or its name. */
  private lost: { kind: Kind; values: Container['values'] } = { kind: null, values: [] };
  private readonly text: string;

  constructor(
    private readonly written: string,
    /** What is behind it is not shown. It is read for the names of values that are. */
    private readonly cut: number,
    private readonly ahead: { left: number },
  ) {
    this.left = ahead.left;
    this.text = withUsualMarks(written);
  }

  read(): string {
    const { cut, ahead } = this;
    const stopped = this.scan(0, this.text.length, 0, 0);
    ahead.left = Math.max(0, Math.min(this.left, ahead.left - Math.max(0, stopped - cut)));
    if (this.isBroken) this.places.push(...this.suspects);
    for (const place of this.places) if (place.end < 0) place.end = cut;
    this.places.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = '';
    let from = 0;
    for (const { start, end, by } of this.places) {
      if (start >= cut) break;
      if (start < from) continue;
      out += this.written.substring(from, start) + by;
      from = end;
    }
    // What is hidden can reach behind the cut.
    return from < cut ? out + this.written.substring(from, cut) : out;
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
    const torn = from === 0 && level === 0 ? TORN_FIRST.exec(text) : null;
    if (torn) {
      open.push(this.tornContainer(torn));
      i = torn[0].length;
    }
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
        } else if ((char === '"' || char === "'" || char === '`' || char === '\\') && this.firstName(i)) {
          this.prose(proseFrom, i, level, slashes);
          // Behind another container: a bracket closed too much.
          if (proseFrom > from) this.isBroken = true;
          open.push(new Container(this.firstName(i)!, false, null, true));
        } else {
          if (char === '}' || char === ']') this.isBroken = true;
          i++;
        }
        continue;
      }
      const next = this.blankEnd(i, to);
      if (next > i) i = next;
      else if (char === ',') {
        // Behind a colon it is one too many: the value is still to come.
        if (around.isPending) this.isBroken = true;
        else {
          around.kind = around.held;
          around.name = around.quote = '';
          around.isPending = false;
        }
        around.isNewItem = true;
        around.isNextToLast = false;
        i++;
      } else if (char === ':' || char === '=') {
        // Its name was not right before it.
        if (!around.isPending && around.last && text[i + 1] !== '=') this.named(around, around.last, '', around.isLastQuoted);
        if (char === ':') this.isBroken = true;
        while (i < to && ':=>'.includes(text[i])) i++;
      } else if (char === '}' || char === ']') {
        i++;
        const behind = text[this.skipped(i, to)];
        const isNameBefore = around.isNextToLast && around.isLastQuoted && around.holdsNames && !around.name;
        const isTooMany = around.isPending ? i < to && !',}])'.includes(behind) : isNameBefore && behind === ':';
        if (isTooMany || around.isPending) this.isBroken = true;
        if (isTooMany) continue;
        this.close(open, char, i, to);
        if (open.length === 0) proseFrom = i;
      } else if (this.commentEnd(i, to) > 0) {
        const after = this.commentEnd(i, to);
        if (level < MAX_LEVELS) this.scan(i + 2, after, level + 1, slashes);
        i = after;
      } else if ((char === '{' || char === '[') && this.expressionEnd(i, to) < 0) {
        this.joined(around, char);
        const isNameless = around.holdsNames && around.isNewItem && !around.name;
        const kind = around.kind ?? (isNameless && around.isLastQuoted ? nameKind(around.last) : null);
        if (isNameless && !kind && (char === '{' || this.quoteAt(this.blankEnd(i + 1, to)))) {
          // A container without a name, where all have one: its bracket is one too many.
          this.isBroken = true;
          i++;
          continue;
        }
        i = this.openContainer(open, i, to, kind, around.name || around.last);
        around.isPending = around.isLastQuoted = around.isNewItem = false;
        around.isNextToLast = true;
        around.last = '';
      } else {
        const token = this.tokenAt(i, to, around.isNextToLast && nameKind(around.last) !== null);
        if (char === '\\' && !token.quote) {
          this.isBroken = true;
          i = token.after;
        } else i = this.token(around, token, to, level);
      }
    }
    if (open.length === 0) this.prose(proseFrom, to, level, slashes);
    // Nobody has looked whether the rest names what is still open.
    const isCutOff = this.isCutOff && to >= cut;
    while (open.length > 0) this.finish(open.pop()!, to, false, isCutOff);
    return i;
  }

  /** `name` is that of what comes now. A quotation mark in it was one too many: the name is what stands behind it. */
  private named(around: Container, name: string, quote: string, isQuoted: boolean): void {
    const parts = name.split(/["'`]/);
    const kind = kindOf(bare((parts.findLast((part) => part.trim()) ?? '').slice(-LONGEST_NAME))) ?? parts.map(nameKind).find((k) => k !== null) ?? null;
    if (around.isPending && around.kind && isQuoted) {
      // `"secrets":"crm":…`: the bracket between them is missing.
      this.isBroken = true;
      around.held = around.kind;
    }
    around.kind = kind ?? around.kind;
    // `"secrets:{"crm":`: its bracket is in the name.
    if (around.kind && isQuoted && /[[{]/.test(name)) around.held = around.kind;
    around.name = parts.map(bare).findLast((part) => part) ?? '';
    around.quote = quote;
    around.lastKind = around.kind;
    around.isPending = true;
    around.isNextToLast = false;
    around.last = '';
    if (around.closes === ']') {
      around.mayBePairs = false;
      around.holdsNames = true;
    }
  }

  /** In a text whose beginning was cut off within its first text, which can be a value, or the name of what follows. */
  private tornContainer([, first, , isNameNext]: RegExpExecArray): Container {
    const container = new Container(isNameNext ? '}' : ']', false, null, true);
    if (isNameNext) {
      container.named = nameKind(first);
      container.values.push({ place: { start: 0, end: first.length, by: HIDDEN }, isHarmlessFor: (kind) => isHarmless(kind, first.trim()) });
    } else this.item(container, first);
    container.isNewItem = true;
    return container;
  }

  /** Two values with no mark between them, one of them in quotes: the first can be the name of the second. */
  private joined(around: Container, second: Quote | string): void {
    const isQuoted = typeof second !== 'string';
    if (!around.isNextToLast || !(isQuoted || (around.isLastQuoted && /[\w{[]/.test(second)))) return;
    this.isBroken = true;
    around.isNewItem = true;
    const name = bare(around.last);
    around.kind = nameKind(name) ?? around.kind;
    around.lastKind = around.kind;
    if (!around.isPending) around.name = name;
    around.isNextToLast = false;
  }

  /** The text beside the containers, without the escapes in it: `\npassword is` has a word `npassword` in it otherwise. */
  private prose(from: number, to: number, level: number, slashes: number): void {
    const end = Math.min(to, this.cut);
    if (from >= end) return;
    const raw = this.written.substring(from, end);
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
      if (around && isNameField(name)) around.mayBeNamed ??= kind;
      return end;
    }
    const place = this.valuePlace(around, { start: i, end: -1, by }, before?.kind ?? null, () => false);
    this.lost = { kind: null, values: [] };
    open.push(new Container(closes, isSettings || (around?.isSettings ?? false), place));
    return i + 1;
  }

  /** What is behind the container at `i`, of which nothing is shown. */
  private containerEnd(i: number, to: number): number {
    const open: string[] = [];
    // How many of each are open, so that nobody has to look for one that is not.
    const count: Record<string, number> = { '}': 0, ']': 0 };
    while (i < to) {
      const char = this.text[i];
      const comment = this.commentEnd(i, to);
      if (comment > 0) i = comment;
      else if (char === '{' || char === '[') {
        const end = this.expressionEnd(i, to);
        if (end < 0) count[open[open.push(char === '{' ? '}' : ']') - 1]]++;
        i = end < 0 ? i + 1 : end;
      } else if (char === '}' || char === ']') {
        i++;
        // One that closes none of them is one too many.
        if (count[char] === 0) this.isBroken = true;
        else {
          let closed: string;
          do count[(closed = open.pop()!)]--;
          while (closed !== char);
        }
        if (open.length === 0) return i;
      } else {
        const quote = this.quoteAt(i);
        i = quote ? this.stringAt(i, quote, to).after : i + 1;
      }
    }
    return to;
  }

  private close(open: Container[], char: string, end: number, to: number): void {
    // One that closes nothing is left alone. One of an outer container closes those in it.
    if (!open.some((c) => c.closes === char)) {
      this.isBroken = true;
      return;
    }
    for (;;) {
      const container = open.pop()!;
      if (container.closes !== char) this.isBroken = true;
      this.finish(container, end, true, false);
      if (container.holdsNames && container.closes === '}') this.lost = { kind: container.values.length === 0 ? container.named : null, values: container.named ? [] : container.values };
      const around = open.at(-1);
      if (around && container.isSettings) around.isBehindSettings = true;
      if (container.closes !== char && container.isSettings) this.lost.kind = 'other';
      // `["X-Api-Key"],"…"]`, `["mysql","--password"],"…"]`
      if (container.closes === ']' && (container.items === 1 || container.before.startsWith('-')) && nameKind(container.before)) this.hideBehind(end, to);
      if (container.closes === char) return;
    }
  }

  /** The text behind a list that ends with the name of a credential, if it has no name itself. */
  private hideBehind(i: number, to: number): void {
    const next = this.skipped(i, to);
    const at = this.text[next] === ',' ? this.skipped(next + 1, to) : next;
    const quote = this.quoteAt(at);
    if (!quote) return;
    const { from, to: end, after } = this.stringAt(at, quote, to);
    const isName = this.text[this.skipped(after, to)] === ':';
    if (!isName && !isHarmless('other', this.text.substring(from, Math.min(end, from + LONGEST_NAME)))) this.hide(from, end);
  }

  private finish(container: Container, end: number, isClosed: boolean, isCutOff: boolean): void {
    if (container.place) container.place.end = end;
    const kind = container.named;
    if (kind || isCutOff) for (const { place, isHarmlessFor } of container.values) if (!isHarmlessFor(kind ?? 'password')) this.hide(place.start, place.end < 0 ? end : place.end, place.by);
    if (container.isGuessed || (container.mayBePairs && (container.items % 2 === 0 || !isClosed))) for (const { start, end: at, by } of container.pairs) this.hide(start, at < 0 ? end : at, by);
    else this.suspects.push(...container.pairs);
    const mayBe = kind ?? container.mayBeNamed ?? this.lost.kind;
    if (mayBe) for (const { place, isHarmlessFor } of [...container.values, ...container.others]) if (!isHarmlessFor(mayBe)) this.suspects.push(place);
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
    if (!isSecond && !/^[\w-]{1,100}$/.test(bare(plain))) list.mayBePairs = false;
    const kind = before ? nameKind(before) : null;
    if (!kind) return { kind: null, isArgument: false };
    // One name after the other: a list of them.
    if (!(isSecond && list.mayBePairs) && !before.startsWith('-') && oneWordKind(plain)) return { kind: null, isArgument: false };
    // In a list that cannot be one of pairs it is only a suspect.
    if (!isSecond) list.mayBePairs = false;
    return { kind, isArgument: /^--?[a-z][\w-]*$/i.test(bare(before)) && !plain.startsWith('-') };
  }

  /** Remembers a value that may turn out to be a credential. */
  private valuePlace(around: Container | undefined, place: Place, pairKind: Kind, isHarmlessFor: IsHarmless): Place | null {
    if (!around || place.start >= this.cut) return null;
    if (around.holdsNames && VALUE_FIELDS.has(around.name.toLowerCase())) {
      around.values.push({ place, isHarmlessFor });
      const { kind } = this.lost;
      if (kind && !isHarmlessFor(kind)) (around.isGuessed ? this.places : this.suspects).push(place);
    } else if (pairKind && !isHarmlessFor(pairKind)) around.pairs.push(place);
    else return null;
    return place;
  }

  private token(around: Container, token: Token, to: number, level: number): number {
    const { text } = this;
    const { from, to: end, quote, after } = token;
    // One that does not end is a text that was cut, unless there are others in it.
    if (quote && after === end && /["'`]/.test(text.substring(from, Math.min(end, from + 2 * LONGEST_NAME)))) this.isBroken = true;
    this.joined(around, quote ?? text[from]);
    const plain = (): string => (end - from > LONGEST_NAME * 2 ? text.substring(end - LONGEST_NAME, end) : text.substring(from, end)).replace(/(?<!\\)\\+(u[0-9a-f]{4}|.?)/gis, (_, char: string) => unescaped(char)).replace(INVISIBLE, '');

    const next = this.skipped(after, to);
    const isName = (text[next] === ':' && (quote !== null || !text.startsWith('//', next + 1))) || (text[next] === '=' && text[next + 1] !== '=');
    if (isName && !token.isExpression) {
      const name = plain();
      if (quote && token.hasBracket && level < MAX_LEVELS) this.scan(from, end, level + 1, quote.slashes);
      // Behind another colon it can be the value as well.
      if (around.isPending) {
        if (around.holdsNames && isNameField(around.name))
          this.rowNamed(
            around,
            name
              .split(/["'`]/)
              .map(nameKind)
              .find((k) => k !== null) ?? null,
          );
        const isHarmlessName: IsHarmless = (kind) => (quote ? isHarmless(kind, name.trim()) : !isCredential(kind, name, false));
        const kind = around.kind ?? (around.isSettings ? 'other' : null);
        if (kind && !isHarmlessName(kind) && (quote || text[next] === ':')) this.hide(from, end);
        else this.valuePlace(around, { start: from, end, by: HIDDEN }, null, isHarmlessName);
      }
      if (quote && around.closes === ']' && !around.holdsNames && nameKind(around.before)) this.suspects.push({ start: from, end, by: HIDDEN });
      this.named(around, name, quote?.raw ?? '', quote !== null);
      if (isOpaque(around.name)) this.hide(from, end);
      return next + (text[next + 1] === '>' ? 2 : 1);
    }

    const value = end - from > LONGEST_NAME * 2 ? null : token.isExpression ? text.substring(from, end) : plain();
    const isNumber = quote === null && value !== null && /^[-+]?\d[\d.e+-]*$/i.test(value);
    const isHarmlessFor = (kind: Kind): boolean => {
      if (value === null) return false;
      if (isNumber) return isHarmless(kind, Number(value));
      // `X-Api-Key",...`: one of its quotation marks is missing.
      const isTorn = `"'\``.includes(text[after] ?? ' ');
      return quote || token.isExpression || isTorn ? isHarmless(kind, value.trim()) : !isCredential(kind, value, around.closes === '}');
    };
    if (quote && !around.kind && !around.isSettings && (token.hasQuote || after === end || IS_TWO_TEXTS.test(text.substring(from, Math.min(end, from + LONGEST_NAME)))) && this.brokenText(around, token)) return after;
    const itself = (token.hasQuote ? value?.split(/["'`]/).findLast((part) => bare(part)) : value) ?? '';
    const { kind: pairKind, isArgument } = around.closes === ']' && !around.holdsNames ? this.item(around, itself) : { kind: null, isArgument: false };
    // First, for the name of the field `key` is one of a credential itself. A name that is broken off may be one.
    if (around.holdsNames && isNameField(around.name) && value !== null) this.rowNamed(around, kindOf(value) ?? (quote && after === end ? 'other' : null));
    // Without a name of its own, as only a mistake makes it: it goes on with what was before it.
    const isNameless = quote !== null && around.holdsNames && !around.isPending && !around.name;
    const kind = around.kind ?? (isArgument ? 'other' : null) ?? (around.isSettings && !isNumber ? 'other' : null) ?? (isNameless ? (nameKind(around.last) ?? around.lastKind) : null);
    around.isPending = false;
    around.last = value ?? '';
    around.isNextToLast = true;
    around.isLastQuoted = quote !== null;
    const by = quote ? HIDDEN : around.quote + HIDDEN + around.quote;
    if (kind && !isHarmlessFor(kind)) {
      this.hide(from, end, by);
      return after;
    }
    const place = { start: from, end, by };
    this.valuePlace(around, place, pairKind, isHarmlessFor);
    if (quote && from < this.cut) {
      const says = oneWordKind(itself);
      around.mayBeNamed ??=
        says ??
        (token.hasSlash
          ? (value
              ?.split(/["'`]/)
              .map(oneWordKind)
              .find((k) => k !== null) ?? null)
          : null);
      if (!says) around.others.push({ place, isHarmlessFor });
      if (around.isBehindSettings && !isHarmlessFor('other')) this.suspects.push(place);
    }
    if (quote && from < this.cut && (token.hasBracket || token.hasSlash || after === end)) {
      if (level < MAX_LEVELS) this.scan(from, end, level + 1, quote.slashes);
      else this.hide(from, end);
    }
    return after;
  }

  /** What a row says about its value. */
  private rowNamed(row: Container, kind: Kind): void {
    row.named ??= kind;
    // Its value was behind a bracket that closed too much.
    if (kind) for (const { place, isHarmlessFor } of this.lost.values) if (!isHarmlessFor(kind)) (row.isGuessed ? this.places : this.suspects).push(place);
  }

  /** `"X-Api-Key,"…"`, `"val:"…"`: a quotation mark is missing in it, so it is a name and what comes behind. */
  private brokenText(around: Container, { from, to: end, after, quote, hasQuote }: Token): boolean {
    const text = this.text.substring(from, Math.min(end, from + 2 * LONGEST_NAME));
    // `'"...`, `\\"...",`: the first mark is one too many, and took all the others with it.
    const says =
      after === end && (/^["'`]/.test(text) || (hasQuote && quote!.slashes > 0))
        ? text
            .split(/["'`]/)
            .map(nameKind)
            .find((k) => k !== null)
        : null;
    if (says) {
      this.isBroken = true;
      around.mayBeNamed ??= says;
      this.hide(from, end);
      return true;
    }
    const at = text.search(/[,:=\s[{\\]*["'`]/);
    const name = at > 0 ? bare(text.substring(0, at)) : '';
    // Behind it an operator, as in code: a text that ended there.
    if (!IS_NAME.test(name) || /^[,:=\s[{\\]*["'`]\s*[^\s\w,:=[{\\"'`-]/.test(text.substring(at))) return false;
    this.isBroken = true;
    const start = from + at + /^[,:=\s[{\\]*["'`]/.exec(text.substring(at))![0].length;
    // `"X-Api-Key""`: that is all of it.
    if (!bare(this.text.substring(start, Math.min(end, start + LONGEST_NAME)))) return false;
    if (isNameField(name)) this.rowNamed(around, nameKind(this.text.substring(start, Math.min(end, start + LONGEST_NAME))));
    const kind = kindOf(name);
    if (kind) {
      this.hide(start, end);
      around.kind = around.lastKind = kind;
      if (/[[{]/.test(this.text.substring(from, start + 4))) around.held = kind;
      around.last = '';
      return true;
    }
    const isValueName = VALUE_FIELDS.has(name.toLowerCase());
    if (isValueName) {
      around.values.push({ place: { start, end, by: HIDDEN }, isHarmlessFor: () => false });
      if (this.lost.kind) this.suspects.push({ start, end, by: HIDDEN });
    }
    return isValueName;
  }

  private tokenAt(i: number, to: number, isBehindName: boolean): Token {
    // `b'…'` and `u'…'` are texts of Python.
    const from = 'bruBRU'.includes(this.text[i]) && !isWordCharacter(this.text[i - 1]) ? i + 1 : i;
    const quote = this.quoteAt(from, isBehindName);
    if (quote) {
      const string = this.stringAt(from, quote, to);
      this.left = Math.max(0, this.left - Math.max(0, string.after - Math.max(i, this.cut)));
      return string;
    }
    const { text } = this;
    const expression = this.expressionEnd(i, to);
    if (expression > 0) return { start: i, after: expression, from: i, to: expression, quote: null, isExpression: true, hasBracket: false, hasSlash: false, hasQuote: false };
    let end = i + 1;
    if (text.charCodeAt(i) === SLASH) while (end < to && text.charCodeAt(end) === SLASH) end++;
    else while (end < to && !ENDS_WORD.has(text.charCodeAt(end)) && !isBlank(text.charCodeAt(end))) end++;
    return { start: i, after: end, from: i, to: end, quote: null, isExpression: false, hasBracket: false, hasSlash: false, hasQuote: false };
  }

  private stringAt(i: number, quote: Quote, to: number): Token {
    const { text } = this;
    const from = Math.min(to, i + quote.raw.length);
    const found = { start: i, from, quote, isExpression: false, hasBracket: false, hasSlash: false, hasQuote: false };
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
        found.hasQuote ||= slashes <= quote.slashes;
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
    if (char === '#' && next > i) return true;
    if (char === '{') return text[next + 1] === '{' || text[next + 1] === '%';
    if (next === i) return false;
    if (char === '"' || char === "'" || char === '`') return true;
    for (let j = i; j < next; j++) if (text[j] === '\n' || (text[j] === '\\' && text[j + 1] === 'n')) return true;
    return false;
  }

  private quoteAt(i: number, isBehindName = false): Quote | null {
    const { text } = this;
    let j = i;
    while (text.charCodeAt(j) === SLASH) j++;
    const slashes = j - i;
    const char = text[j];
    if (char === '"') return { raw: text.substring(i, j + 1), mark: char, slashes, isCode: false };
    if (char === "'" || char === '`') {
      // The one in `don't` is none.
      const isInWord = slashes === 0 && char === "'" && !(isBehindName && !/^'(?:s|t|re|ve|ll|d|m)\b/.test(text.substring(i, i + 4))) && isWordCharacter(text[i - 1]) && !(/[bru]/i.test(text[i - 1]) && !isWordCharacter(text[i - 2]));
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
    if (text[i] === '#') return /[\s,:[{]/.test(text[i - 1] ?? ' ') ? this.lineEndAt(i, to) : -1;
    if (text[i] !== '/') return -1;
    if (text[i + 1] === '*') {
      if (i + 2 < this.starEnd.from || i + 2 > this.starEnd.at) this.starEnd = { from: i + 2, at: text.indexOf('*/', i + 2) };
      const { at } = this.starEnd;
      if (at < 0) this.starEnd.at = text.length;
      return at < 0 || at + 2 > to ? -1 : at + 2;
    }
    if (text[i + 1] !== '/' || text[i - 1] === ':') return -1;
    let j = i + 2;
    while (j < to && text[j] !== '\n' && !(text[j] === '\\' && text[j + 1] === 'n')) j++;
    return j;
  }

  /** Behind a comment of the kind `# …`. On the last line it is none: too much could be behind it. */
  private lineEndAt(i: number, to: number): number {
    if (i < this.lineEnd.from || i > this.lineEnd.at) {
      const [plain, coded] = ['\n', '\\n'].map((end) => this.text.indexOf(end, i)).map((at) => (at < 0 ? this.text.length : at));
      this.lineEnd = { from: i, at: Math.min(plain, coded) };
    }
    return this.lineEnd.at < to ? this.lineEnd.at : -1;
  }

  private skipped(i: number, to: number): number {
    for (;;) {
      i = this.blankEnd(i, to);
      const end = this.commentEnd(i, to);
      if (end < 0) return i;
      i = end;
    }
  }

  /** What would close the container whose beginning is missing before `i`. */
  private firstName(i: number): string | null {
    if (this.text[i - 1] === '\\') return null;
    FIRST_NAME.lastIndex = FIRST_ITEM.lastIndex = i;
    if (FIRST_NAME.test(this.text)) return '}';
    const item = FIRST_ITEM.exec(this.text);
    return item && kindOf(item[2]) ? (item[3] ? '}' : ']') : null;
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
const CODED_MARKS = ['[', ']', '{', '}', ':', ','].map((mark) => [new RegExp(`(?<!\\\\)\\\\+u00${mark.charCodeAt(0).toString(16)}`, 'gi'), mark] as const);
/** Brackets, colons and commas that are written as codes, as nobody does it who has nothing to hide. */
export function withPlainBrackets(text: string): string {
  if (!text.includes('\\u00')) return text;
  // eslint-disable-next-line no-restricted-syntax -- the rest is put behind it again
  return CODED_MARKS.reduce((plain, [code, mark]) => plain.replace(code, mark), text.substring(0, MAX_DECODED)) + text.substring(MAX_DECODED);
}
