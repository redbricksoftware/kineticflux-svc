import type { StreamEntry } from './redisStreamHelpers.js';
import { runEventForViewers } from './runEventForViewers.js';

/** What a viewer gets of one event. The trace of the steps keeps the whole block, for after the run. (runner-255-01) */
export const MAX_LIVE_EVENT_BYTES = 256 * 1024;
/** Room for the mark `shortened`. */
const MARK_BYTES = 100;
/** An entry of an object that is no larger than this is small. */
const SMALL_BYTES = MAX_LIVE_EVENT_BYTES / 16;
/** `JSON.parse` takes any depth, a function that calls itself does not. */
const MAX_DEPTH = 100;

/** In a row such as { name: 'X-Api-Key', value: '…' } these say what the value is. */
const NAMING = ['key', 'name', 'header', 'fieldName', 'displayName'];

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** The size of a value as JSON, or Infinity as soon as it is more than `max`: a large value is not read to its end. */
function sizeUpTo(value: unknown, max: number, depth = 0): number {
  if (typeof value === 'string') return value.length > max ? Infinity : withinMax(jsonBytes(value), max);
  if (typeof value !== 'object' || value === null) return withinMax(jsonBytes(value), max);
  if (depth > MAX_DEPTH) return Infinity;
  let size = 2;
  if (Array.isArray(value)) {
    for (const item of value as unknown[]) {
      size += sizeUpTo(item, max - size, depth + 1) + 1;
      if (size > max) return Infinity;
    }
    return size;
  }
  for (const key in value) {
    size += sizeUpTo(key, max - size) + 1;
    size += sizeUpTo((value as Record<string, unknown>)[key], max - size, depth + 1) + 1;
    if (size > max) return Infinity;
  }
  return size;
}
const withinMax = (size: number, max: number): number => (size > max ? Infinity : size);

/**
 * As much of a JSON value as fits, in whole texts and numbers: the beginning of a list, and of an
 * object the small entries first. A text that does not fit is replaced by its size. `undefined`
 * when there is no room even for that.
 */
function partOf(value: unknown, max: number, depth = 0): unknown {
  if (sizeUpTo(value, max, depth) <= max) return value;
  if (typeof value === 'string') {
    const note = `[${Math.ceil(Buffer.byteLength(value) / 1024)} KB, too long for the live view]`;
    return jsonBytes(note) <= max ? note : undefined;
  }
  if (typeof value !== 'object' || value === null || depth > MAX_DEPTH || max < 2) return undefined;
  return Array.isArray(value) ? startOf(value, max, depth) : entriesOf(value as Record<string, unknown>, max, depth);
}

function startOf(list: readonly unknown[], max: number, depth: number): unknown[] {
  const kept: unknown[] = [];
  let left = max - 2;
  for (const item of list) {
    const part = partOf(item, left - 1, depth + 1);
    if (part !== item) {
      // Half a row at the end of a table would look as if the data had gaps.
      if (part !== undefined && kept.length === 0) kept.push(part);
      break;
    }
    kept.push(item);
    left -= jsonBytes(item) + 1;
  }
  return kept;
}

function entriesOf(row: Record<string, unknown>, max: number, depth: number): Record<string, unknown> {
  const entries: Array<{ key: string; item: unknown; size: number }> = [];
  // An object can have millions of names. Those after enough small ones to fill all the room are not read. (svc-1016-07)
  let small = 0;
  for (const key in row) {
    const size = sizeUpTo(key, max) + sizeUpTo(row[key], max, depth + 1);
    entries.push({ key, item: row[key], size });
    if (size <= SMALL_BYTES) small += size;
    if (small > max) break;
  }
  const inOrder = entries.map(({ key }) => key);
  entries.sort((a, b) => (a.size === b.size ? 0 : a.size - b.size));
  const kept = new Map<string, unknown>();
  let left = max - 2;
  for (const { key, item } of entries) {
    const room = left - sizeUpTo(key, left) - 2;
    const part = partOf(item, room, depth + 1);
    if (part === undefined) continue;
    kept.set(key, part);
    left = room - jsonBytes(part);
  }
  // The masking could not tell any more that it is a credential.
  if (NAMING.some((key) => key in row && kept.get(key) !== row[key])) kept.delete('value');
  // In their order.
  return Object.fromEntries(inOrder.flatMap((key) => (kept.has(key) ? [[key, kept.get(key)]] : [])));
}

/**
 * An event of a run for those who watch it, without credentials and no larger than they can take.
 *
 * What is too much is left out before the masking, which would hold up the whole process for
 * seconds with a block of 50 MB (svc-1016-07). So nothing may be cut within a text: most kinds of
 * credentials are only known by their end, by the JSON text around them, or by a name beside them.
 *
 * @param event `rawPayload`, parsed.
 */
export function runEventForLiveView(rawPayload: string, event: object): string {
  const originalBytes = Buffer.byteLength(rawPayload);
  let max = MAX_LIVE_EVENT_BYTES - MARK_BYTES;
  let shown = originalBytes <= MAX_LIVE_EVENT_BYTES ? runEventForViewers(rawPayload) : maskedPart(event, max, originalBytes);
  // The mark for a hidden value can be longer than the value. (svc-1016-07)
  for (let bytes = Buffer.byteLength(shown); bytes > MAX_LIVE_EVENT_BYTES; bytes = Buffer.byteLength(shown)) {
    max = Math.floor((max * MAX_LIVE_EVENT_BYTES * 0.95) / bytes);
    shown = maskedPart(event, max, originalBytes);
  }
  return shown;
}

function maskedPart(event: object, max: number, originalBytes: number): string {
  const part = partOf(event, max) as Record<string, unknown>;
  if (part === event) return runEventForViewers(JSON.stringify(event));
  const shortened = { originalBytes };
  const { block } = part;
  const marked = typeof block === 'object' && block !== null ? { ...part, block: { ...block, shortened } } : { ...part, shortened };
  return runEventForViewers(JSON.stringify(marked));
}

/** Whether an event takes long to read. Many can come in one page of the stream, so let others go on after it. */
export const isLargeEntry = ([, fields]: StreamEntry): boolean => fields.some((field) => field.length > MAX_LIVE_EVENT_BYTES / 16);
