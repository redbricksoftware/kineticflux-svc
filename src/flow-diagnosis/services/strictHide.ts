import { isRow } from '../../shared/hideInError.js';
import { decoded, HIDDEN, hideInText, isHarmless, type Kind, kindOf, lastWord, NAME_FIELDS, nameShown, SETTINGS, VALUE_FIELDS } from './credentialWords.js';
import { hideInMarkup } from './hideInMarkup.js';
import { hideInStructure, withPlainBrackets } from './hideInStructure.js';

/**
 * Hides what `hideInError` leaves to a reader who may see the flow anyway, but what a model provider must
 * not get (svc-051-02): credentials under rarer names, in pairs and rows, in prose, on command lines, in SQL,
 * and in the path of an address. What is hidden too much costs a diagnosis a detail, never more.
 *
 * Long texts are cut first. The filters need time for each character, and nobody sends the model more than
 * that anyway. Never inside a word: half a credential would not be recognised. Of an object its small
 * fields come first, so that a large body does not push out the method and the address beside it.
 */
const MAX_TEXT = 12_000;
/** Of all that one hider is given: about twice of what is sent in the end, so that there is a choice. */
const MAX_TOTAL = 150_000;
/** Of what is behind the cuts, for the names of values that are before them. When it is used up, such values are hidden. */
const MAX_AHEAD = 1_000_000;
const MAX_DEPTH = 32;

const leftOut = (n: number): string => `… (${n} characters left out)`;

/** What a credential, an address or a word is made of: ASCII without blanks, commas, double quotes and brackets. */
const IN_WORD = /[!#-+.-Z\\^-z|~-]/;
/** Before the word that would be cut. Goes back over it by hand: a pattern would try again from each of its letters. */
function cutAt(text: string, max: number): number {
  if (text.length <= max) return text.length;
  let end = max;
  if (IN_WORD.test(text[end])) while (end > 0 && IN_WORD.test(text[end - 1])) end--;
  return /[\uDC00-\uDFFF]/.test(text[end]) ? Math.max(0, end - 1) : end;
}

/** `payload=%7B%22secrets%22…`: of what is encoded for an address, all is hidden or nothing. */
function hideInEncoded(text: string): string {
  if (!/%(?:25)*[57]b/i.test(text)) return text;
  return text.replace(/[^\s"'<>&]+/g, (word) => {
    const start = word.search(/%(?:25)*[57]b/i);
    if (start < 0) return word;
    const plain = decoded(word.slice(start));
    return hideInText(hideInStructure(plain, plain.length, { left: 0 })) === plain ? word : word.slice(0, start) + HIDDEN;
  });
}

/** About how many characters there are to read in `value`, counted up to `most`. */
function sizeOf(value: unknown, most: number): number {
  let size = 0;
  const open = [value];
  while (open.length > 0 && size <= most) {
    const one = open.pop();
    size += 8;
    if (typeof one === 'string') size += one.length;
    else if (typeof one === 'object' && one !== null) {
      for (const key in one) {
        size += 8 + key.length;
        if (size > most) break;
        open.push((one as Record<string, unknown>)[key]);
      }
    }
  }
  return size;
}
/** What a field gets at least, as long as there is something left. */
const LEAST_SHARE = 500;

class Pass {
  constructor(
    private left: number,
    private readonly ahead: { left: number },
  ) {}

  get charactersLeft(): number {
    return Math.max(0, this.left);
  }

  walk(value: unknown, depth = 0): unknown {
    this.left -= 8;
    if (typeof value === 'string') return this.text(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth > MAX_DEPTH || this.left <= 0) return Array.isArray(value) ? ['… (left out)'] : { '…': 'left out' };
    if (Array.isArray(value)) return this.list(value, depth);
    return isRow(value) ? this.row(value, depth) : value;
  }

  private text(written: string): string {
    const text = withPlainBrackets(written);
    const end = cutAt(text, Math.min(MAX_TEXT, Math.max(0, this.left)));
    this.left -= end;
    const structure = hideInStructure(text, end, this.ahead);
    const shown = hideInText(hideInEncoded(hideInMarkup(structure + text.slice(end, end + MAX_TEXT), structure.length)));
    return end < text.length ? shown + leftOut(text.length - end) : shown;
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
    const all = Object.entries(row);
    const named = NAME_FIELDS.map((field) => all.find(([k]) => k.toLowerCase() === field)?.[1])
      .map((name) => (typeof name === 'string' ? kindOf(name) : null))
      .find((kind) => kind !== null);
    // Each costs 8 characters at least.
    const fields = all.slice(0, Math.ceil(this.left / 8));
    const shown = new Map<string, unknown>();
    let isWhole = fields.length === all.length;
    for (const [i, share] of this.shares(fields.map(([, value]) => value))) {
      if (this.left <= 0) {
        isWhole = false;
        break;
      }
      const [key, value] = fields[i];
      const before = this.left;
      this.left = share - key.length;
      const hidden = this.field(key, value, named ?? null, depth);
      if (hidden !== undefined) shown.set(key, hidden);
      this.left += before - share;
    }
    const out: Record<string, unknown> = {};
    for (const [key] of fields) if (shown.has(key)) out[nameShown(key, out)] = shown.get(key);
    if (!isWhole) out['…'] = 'left out';
    return out;
  }

  /** The index of each value and how much of it may be read, small ones first. What one does not need goes to the next. */
  private *shares(values: unknown[]): Generator<[index: number, share: number]> {
    const even = this.left / Math.max(1, values.length);
    const sizes = values.map((value) => sizeOf(value, even));
    let rest = values.length;
    for (const i of [...values.keys()].sort((a, b) => sizes[a] - sizes[b])) {
      yield [i, Math.min(this.left, Math.max(LEAST_SHARE, Math.floor(this.left / rest--)))];
    }
  }

  /** `named`: what the row says about its value. Undefined: not even the name is shown, it would say that there was one. */
  private field(key: string, value: unknown, named: Kind, depth: number): unknown {
    const kind = kindOf(key);
    const holdsSettings = typeof value === 'object' && SETTINGS.has(lastWord(key));
    if (kind && !holdsSettings && !isHarmless(kind, value)) return undefined;
    if (named && VALUE_FIELDS.has(key.toLowerCase()) && !isHarmless(named, value)) return HIDDEN;
    return holdsSettings ? withoutTexts(value) : this.walk(value, depth + 1);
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

/** Makes a value fit for a model provider: without credentials, and of at most `max` characters, as long as the total lasts. */
export function hiderForModel(): { hide: <T>(value: T, max?: number) => T; isSpent: () => boolean } {
  let left = MAX_TOTAL;
  const ahead = { left: MAX_AHEAD };
  const hide = <T>(value: T, max = MAX_TOTAL): T => {
    const pass = new Pass(Math.min(max, left), ahead);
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
