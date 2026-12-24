import { credentialPlacesIn, joined, type Place } from '../../assist/tools/mutation/secrets-in-text.js';
import { decoded, HIDDEN, isAboutFault, isCredential, isHarmless, isOrdinary, type Kind, kindOf, NAME_FIELDS, VALUE_FIELDS, withoutEnd } from './credentialWords.js';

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
const ENTRY_BEHIND = /(?<=[\s"'`({,>])((?:-[ \t]{1,16}){0,8})(["']?)([A-Za-z_][\w.-]{0,199})\2[ \t]{0,16}:(?:[ \t]{1,64}((?:[&!]\S{0,100}[ \t]{1,16}){0,4}\S*))?$/;
const LONGEST_LINE = 5000;
/** `|`, `>-`: the lines below are one text, as they are below what was hidden before. `&anchor`, `!!binary` and a comment are no value. */
const NO_VALUE = /^(?:(?:[|>][+\-\d]{0,2}|\[REDACTED\]|[&!][^\s]{0,100})[ \t]*)*(?:#.*)?$/;
const COMMENT = /[ \t]#.*$/;
/** `!!str x` and `&anchor x`. */
const BEFORE_VALUE = /^(?:[&!]\S{0,100}[ \t]{1,16}){1,4}/;
const isNameField = (name: string): boolean => NAME_FIELDS.includes(name.toLowerCase());
/** Also `valueFrom`, `stringValue` and `literal`, as Kubernetes has them. */
const isValueField = (name: string): boolean => VALUE_FIELDS.has(name.toLowerCase()) || /^value|value$|^literals?$/i.test(name);

/** What a message says below `Invalid token:`: where in a program it was, and with which request. */
const SAID_BELOW = [
  /^at (?:\S.*:\d+:\d+\)?|\S.* \((?:<anonymous>|native|index \d+)\)|<anonymous>)$/,
  /^File "[^"]+", line \d+(?:, in \S+)?$/,
  /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (?:https?:\/)?\/\S*$/,
  /^(?:status(?: code)?:?|HTTP(?:\/[\d.]+)?) \d{3}(?: [A-Z][A-Za-z ]{0,40})?$/i,
];
/** Of the messages about a password, besides those that `isOrdinary` knows. */
const OF_RULES = new Set(
  'be is are was has have must should can cannot may need needs contain contains include includes match have at least most more less than one two characters character letters letter digits digit numbers number symbol symbols uppercase lowercase upper lower case short long common empty again'.split(
    ' ',
  ),
);
/** `is too short` and `must be at least 8 characters`: only such words, and a number. A password of several words has others. */
const isAboutOne = (line: string): boolean => {
  const words = line.replace(/[.!]$/, '').split(/,?[ \t]+/);
  return words.length > 1 && /^(?:is|are|was|has|have|must|should|can|cannot|may|needs?)$/i.test(words[0]) && words.every((word) => OF_RULES.has(word.toLowerCase()) || /^\d{1,3}$/.test(word) || (/^[a-z]+$/.test(word) && isOrdinary(word)));
};
const isMessage = (line: string): boolean => SAID_BELOW.some((form) => form.test(line)) || isAboutOne(line);

/** The entry that a line is, or ends with. Its column is not known when it stands behind other text. */
function entryOf(line: string): { name: string; value: string; isItem: boolean; column: number | null } | null {
  // The end of a very long line is no name.
  if (line.length > LONGEST_LINE) return null;
  const behind = ENTRY_BEHIND.exec(line);
  if (behind) {
    const [, items, , name, value = ''] = behind;
    const isNeeded = NO_VALUE.test(value) || BEFORE_VALUE.test(value) ? kindOf(name) !== null : isNameField(name) && kindOf(value) !== null;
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
    return [start + blanks + (BEFORE_VALUE.exec(value.trimStart())?.[0].length ?? 0), start + value.length];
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
      if (isNameField(name) && !NO_VALUE.test(value)) {
        const kind = kindOf(text.slice(...valueAt).replace(/^["']|["']$/g, ''));
        if (kind !== null) {
          row.kind = kind;
          for (const place of row.waiting.splice(0)) found(kind, row, place);
        }
      }
      const inBlock = block?.kind ?? null;
      const isValue = isValueField(name);
      const kind = kindOf(name) ?? inBlock ?? (isValue ? row.kind : null);
      if (!NO_VALUE.test(value)) {
        // `password: x` on one line is read by hideInText, which knows a sentence from a setting. But below `db:` it takes the name for the value.
        const written = text.slice(...valueAt);
        if (inBlock !== null || isValue || ((entry.column !== null || BEFORE_VALUE.test(value)) && !/\s/.test(written) && isCredential(kind, written, false))) found(kind, isValue ? row : undefined, valueAt);
      } else if (kind !== null || isValue) blocks.push({ column: entry.column ?? 0, kind, isText: /^[|>[]/.test(value), row: isValue ? row : undefined });
    } else if (block && line[lead] !== '#') {
      const dash = /^(?:-[ \t]{1,16})*/.exec(line.slice(lead))![0].length;
      if (!isMessage(line.slice(lead + dash).trimEnd())) found(block.kind, block.row, scalar(start + lead + dash, end));
    }
    start = lineEnd + 1;
  }
  return places;
}

/** `<Password><Value>x</Value></Password>`: the texts of the elements in one whose name gives them away. */
const TAG = /<(\/?)([A-Za-z_][\w:.-]{0,199})(?:\s[^<>]{0,2000})?>/g;
function placesInElements(text: string): Place[] {
  const tags = [...text.matchAll(TAG)].filter(([whole]) => !whole.endsWith('/>'));
  // `Bearer <token> was refused` opens nothing.
  const lastEnd = new Map(tags.filter(([, isEnd]) => isEnd !== '').map((tag) => [tag[2], tag.index]));
  const places: Place[] = [];
  let open: { name: string; depth: number; kind: Kind } | null = null;
  for (const [i, tag] of tags.entries()) {
    const [whole, isEnd, name] = tag;
    if (!open) {
      const kind = isEnd === '' && !isNameField(name) ? kindOf(name.slice(name.indexOf(':') + 1)) : null;
      if (kind !== null && (lastEnd.get(name) ?? -1) > tag.index) open = { name, depth: 1, kind };
    } else if (name === open.name) {
      open.depth += isEnd ? -1 : 1;
      if (open.depth === 0) open = null;
    }
    if (!open) continue;
    const start = tag.index + whole.length;
    const value = text.slice(start, tags[i + 1]?.index ?? start);
    if (!isHarmless(open.kind, value.trim()) && !isAboutFault(value)) places.push([start + value.length - value.trimStart().length, start + value.trimEnd().length]);
  }
  return places;
}

/** `auth[password]=x`, `secrets[crm]=x`, and `[password] => x` as PHP prints it, wherever it stands. */
const IN_BRACKETS = /(?<![\w.-])([\w.-]{0,100})((?:(?:\[|%5B)[\w.-]{0,100}(?:\]|%5D)){1,8})[ \t]{0,4}(?:=(?![>=])[ \t]{0,4}([^\s&"'`<>#]{1,4000})|=>[ \t]{0,4}(\S[^\r\n]{0,3999}))/gi;
function placesInBrackets(text: string): Place[] {
  const fields = [...text.matchAll(IN_BRACKETS)].map((m) => {
    const names = [m[1], ...m[2].split(/\]|%5D/i).map((part) => part.replace(/^(?:\[|%5B)/i, ''))].filter(Boolean);
    const value = (m[3] ?? m[4]).trimEnd();
    const end = m.index + m[0].trimEnd().length;
    return { names, value, place: [end - value.length, end] as const, row: names.slice(0, -1).join(' '), last: names.at(-1) ?? '' };
  });
  // headers[0][name]=Authorization&headers[0][value]=x
  const named = new Map(fields.filter(({ last, value }) => isNameField(last) && kindOf(decoded(value)) !== null).map(({ row, value }) => [row, kindOf(decoded(value))]));
  return fields.flatMap(({ names, value, place, row, last }): Place[] => {
    const kind =
      names
        .filter((name) => !isNameField(name))
        .map(kindOf)
        .find((one) => one !== null) ?? (isValueField(last) ? (named.get(row) ?? null) : null);
    return kind === null || isHarmless(kind, value) || value === 'Array' ? [] : [place];
  });
}

/** The header of a part of a multipart form, up to the blank line before its value. */
const PART = /form-data;(?:[^\r\n]{0,300}?[;\s])?name[ \t]{0,4}=[ \t]{0,4}"?([^"\r\n;]{1,200})"?[^\r\n]{0,300}(?:\r?\n[^\r\n]{1,300}){0,8}\r?\n\r?\n/gi;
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
  const namesOne = (name: string): boolean => !isNameField(name) && kindOf(name) !== null;
  const isWritten = (value: string, name = ''): boolean => !isHarmless(kindOf(name), value) && !(/tokens$/i.test(name) && /^\d+$/.test(withoutEnd(value))) && !isAboutFault(value);
  const places = [...credentialPlacesIn(text, namesOne, isWritten), ...placesInElements(text), ...placesInBrackets(text), ...placesInParts(text), ...placesInYaml(lines)]
    .filter(([from, to]) => from < to)
    .map(([from, to]): Place => [placeIn(from), placeIn(to)]);
  let shown = '';
  let at = 0;
  for (const [from, to] of joined(places)) {
    if (from >= end) break;
    shown += raw.slice(at, from) + HIDDEN;
    at = to;
  }
  return shown + raw.slice(at, end);
}
