import { credentialPlacesIn, joined, type Place } from '../../assist/tools/mutation/secrets-in-text.js';
import { HIDDEN, isHarmless, type Kind, kindOf, NAME_FIELDS, VALUE_FIELDS } from './credentialWords.js';

/**
 * The text as it is meant, when it stands in JSON (`\n`, `\"`, `\u003c`), also in several layers, or in XML (`&lt;`),
 * and the place that each character had. `lines` is the same with the end of a text of JSON as the end of a line.
 */
function unescaped(raw: string): { text: string; lines: string; placeIn: (at: number) => number } {
  const ESCAPED = /(?<!\\)\\+(?:u00([2-7][0-9a-f])|["'`/nrt])|&(?:lt|gt|quot|apos|amp);/gi;
  const MEANS: Record<string, string> = { n: '\n', r: '\r', t: '\t', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };
  let deepest = 0;
  for (const [one] of raw.matchAll(/(?<!\\)\\+n/g)) deepest = Math.max(deepest, one.length - 1);
  const places = new Uint32Array(raw.length + 1);
  const text: string[] = [];
  const lines: string[] = [];
  let length = 0;
  let from = 0;
  const keepUpTo = (end: number): void => {
    const part = raw.slice(from, end);
    text.push(part);
    lines.push(deepest > 0 ? part.replaceAll('"', '\n') : part);
    while (from < end) places[length++] = from++;
  };
  for (const m of raw.matchAll(ESCAPED)) {
    const [one, code] = m;
    keepUpTo(m.index);
    const char = code ? String.fromCharCode(parseInt(code, 16)) : (MEANS[one.startsWith('&') ? one.toLowerCase() : one.slice(-1)] ?? one.slice(-1));
    text.push(char);
    lines.push(char === '"' && one.lastIndexOf('\\') + 1 < deepest ? '\n' : char);
    places[length++] = m.index;
    from = m.index + one.length;
  }
  keepUpTo(raw.length);
  places[length] = raw.length;
  return { text: text.join(''), lines: lines.join(''), placeIn: (at) => places[at] };
}

/** `- name: value` or `name:` as a line. */
const ENTRY = /^([ \t]*(?:-[ \t]{1,16}){0,8})(["']?)([A-Za-z_][\w.-]{0,199})\2[ \t]{0,16}:(?:[ \t]{1,64}(\S.*)?)?$/;
/** The same with one word as its value, behind other text: `HTTP 400 - name: API_KEY`. */
const ENTRY_BEHIND = /(?<=[\s"'`({,>])((?:-[ \t]{1,16}){0,8})(["']?)([A-Za-z_][\w.-]{0,199})\2[ \t]{0,16}:(?:[ \t]{1,64}(\S*))?$/;
const LONGEST_LINE = 5000;
/** `|`, `>-`: the lines below are one text, as they are below what was hidden before. `&anchor`, `!!binary` and a comment are no value. */
const NO_VALUE = /^(?:(?:[|>][+\-\d]{0,2}|\[REDACTED\]|[&!][^\s]{0,100})[ \t]*)*(?:#.*)?$/;
const COMMENT = /[ \t]#.*$/;
/** Of a stack, which can stand below `Invalid token:`. */
const FRAME = /^\s*at \S.*:\d+:\d+\)?$/;

/** The entry that a line is, or ends with. Its column is not known when it stands behind other text. */
function entryOf(line: string): { name: string; value: string; isItem: boolean; column: number | null } | null {
  // The end of a very long line is no name.
  if (line.length > LONGEST_LINE) return null;
  const behind = ENTRY_BEHIND.exec(line);
  if (behind) {
    const [, items, , name, value = ''] = behind;
    const isNeeded = NO_VALUE.test(value) ? kindOf(name) !== null : NAME_FIELDS.includes(name.toLowerCase()) && kindOf(value) !== null;
    if (isNeeded && !/^[ \t]*(?:-[ \t]*)*["']?$/.test(line.slice(0, behind.index))) return { name, value, isItem: items !== '', column: null };
  }
  const whole = ENTRY.exec(line);
  if (!whole) return null;
  const [, before, , name, value = ''] = whole;
  return { name, value, isItem: before.includes('-'), column: before.length };
}

interface Row {
  column: number;
  kind: Kind;
  /** Values that were read before the name. */
  waiting: Place[];
}

/** The values in YAML: below a name, and in rows with a name and a value. */
function placesInYaml(text: string): Place[] {
  const places: Place[] = [];
  const rows: Row[] = [];
  /** Entries without a value on their own line, which the lines below belong to. */
  const blocks: Array<{ column: number; kind: Kind; isText: boolean; row: Row | undefined }> = [];
  const found = (kind: Kind, row: Row | undefined, place: Place): void => {
    const value = text.slice(...place).replace(/^(["'])(.*)\1$/, '$2');
    if (kind !== null ? !isHarmless(kind, value) : value !== '') (kind !== null ? places : (row?.waiting ?? [])).push(place);
  };
  /** Without the blanks around it, and without a comment. */
  const scalar = (start: number, end: number): Place => {
    const written = text.slice(start, end);
    const value = (/^["']/.test(written.trimStart()) ? written : written.replace(COMMENT, '')).trimEnd();
    const blanks = value.length - value.trimStart().length;
    return [start + blanks, start + value.length];
  };

  let start = 0;
  while (start <= text.length) {
    const next = text.indexOf('\n', start);
    const lineEnd = next < 0 ? text.length : next;
    const end = text[lineEnd - 1] === '\r' && lineEnd > start ? lineEnd - 1 : lineEnd;
    const line = text.slice(start, end);
    const lead = line.length - line.trimStart().length;
    const isBlank = lead === line.length;
    if (isBlank) {
      start = lineEnd + 1;
      continue;
    }
    const isItem = /^-(?:\s|$)/.test(line.slice(lead, lead + 2));
    while (blocks.length > 0 && !(lead > blocks.at(-1)!.column || (lead === blocks.at(-1)!.column && isItem && !blocks.at(-1)!.isText))) blocks.pop();
    const block = blocks.at(-1);
    const entry = entryOf(line);
    if (block?.isText) found(block.kind, block.row, [start + lead, end]);
    else if (entry) {
      const { name, value, isItem: beginsRow } = entry;
      // Behind other text the lines below say where the row stands.
      const column = entry.column ?? /^[ \t]*/.exec(text.slice(lineEnd + 1, lineEnd + 201))![0].length;
      while (rows.length > 0 && (rows.at(-1)!.column > column || (beginsRow && rows.at(-1)!.column === column))) rows.pop();
      if (rows.at(-1)?.column !== column) rows.push({ column, kind: null, waiting: [] });
      const row = rows.at(-1)!;
      const valueAt: Place = scalar(end - value.length, end);
      const field = name.toLowerCase();
      if (NAME_FIELDS.includes(field) && !NO_VALUE.test(value)) {
        const kind = kindOf(text.slice(...valueAt).replace(/^["']|["']$/g, ''));
        if (kind !== null) {
          row.kind = kind;
          for (const place of row.waiting.splice(0)) found(kind, row, place);
        }
      }
      const inBlock = block?.kind ?? null;
      const isValue = VALUE_FIELDS.has(field);
      const kind = kindOf(name) ?? inBlock ?? (isValue ? row.kind : null);
      if (!NO_VALUE.test(value)) {
        // `password: x` on one line is read by hideInText, which knows a sentence from a setting.
        if (inBlock !== null || isValue) found(kind, isValue ? row : undefined, valueAt);
      } else if (kind !== null || isValue) blocks.push({ column: entry.column ?? 0, kind, isText: /^[|>[]/.test(value), row: isValue ? row : undefined });
    } else if (block && line[lead] !== '#' && !FRAME.test(line)) {
      const dash = /^(?:-[ \t]{1,16})*/.exec(line.slice(lead))![0].length;
      found(block.kind, block.row, scalar(start + lead + dash, end));
    }
    start = lineEnd + 1;
  }
  return places;
}

/** `auth[password]=…`, wherever it stands. */
const IN_BRACKETS = /(?:\[|%5B)([\w.-]{1,100})(?:\]|%5D)=([^\s&"'`<>#]{1,4000})/gi;
const placesInBrackets = (text: string): Place[] =>
  [...text.matchAll(IN_BRACKETS)].flatMap((m): Place[] => {
    const kind = kindOf(m[1]);
    return kind === null || isHarmless(kind, m[2]) ? [] : [[m.index + m[0].length - m[2].length, m.index + m[0].length]];
  });

/** The header of a part of a multipart form, up to the blank line before its value. */
const PART = /form-data;[ \t]{0,8}name="?([^"\r\n;]{1,200})"?[^\r\n]{0,300}(?:\r?\n[^\r\n]{1,300}){0,8}\r?\n\r?\n/gi;
function placesInParts(text: string): Place[] {
  const places: Place[] = [];
  PART.lastIndex = 0;
  for (let m = PART.exec(text); m; m = PART.exec(text)) {
    const start = PART.lastIndex;
    const boundary = text.indexOf('\n--', start);
    const end = boundary < 0 ? text.length : boundary;
    PART.lastIndex = end;
    const kind = kindOf(m[1]);
    const value = text.slice(start, end).trimEnd();
    if (kind !== null && !isHarmless(kind, value)) places.push([start, start + value.length]);
  }
  return places;
}

/**
 * Hides credentials that XML, YAML or the name of a field in a form gives away, whatever they look like, in
 * the first `end` characters. What is behind them is read as well: a name can stand behind its value (svc-1022-01).
 */
export function hideInMarkup(raw: string, end = raw.length): string {
  const { text, lines, placeIn } = unescaped(raw);
  // `key="Region"` names a row, and `maxTokens: 123456789` is a number of them.
  const isCredential = (name: string): boolean => !NAME_FIELDS.includes(name.toLowerCase()) && kindOf(name) !== null;
  const isWritten = (value: string, name = ''): boolean => !isHarmless(kindOf(name), value) && !(/tokens$/i.test(name) && /^\d+$/.test(value));
  const places = [...credentialPlacesIn(text, isCredential, isWritten), ...placesInBrackets(text), ...placesInParts(text), ...placesInYaml(lines)].filter(([from, to]) => from < to).map(([from, to]): Place => [placeIn(from), placeIn(to)]);
  let shown = '';
  let at = 0;
  for (const [from, to] of joined(places)) {
    if (from >= end) break;
    shown += raw.slice(at, from) + HIDDEN;
    at = Math.min(to, end);
  }
  return shown + raw.slice(at, end);
}
