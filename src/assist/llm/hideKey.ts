import { inspect, types } from 'node:util';
import { SECRET_REDACTION_SENTINEL } from '../tools/mutation/secret-pattern-detector.js';
import type { LlmCompleteRequest, LlmProvider, LlmStreamEvent, LlmTurnRequest } from './types.js';

type Hide = (text: string) => string;

/** Shorter texts are no real keys, but words: `ollama` is what an Ollama server gets, which needs none. */
const MIN_KEY_LENGTH = 8;
const BASE64_CHARACTER = /[A-Za-z0-9+/]/;

const literally = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/**
 * What a base64 text has of `key`, whatever stands before it: a character holds six bits, so there are three
 * ways, and the characters at both ends also hold bits of the neighbours.
 */
function base64Parts(key: string): string[] {
  return [0, 1, 2].map((before) => {
    const bytes = Buffer.concat([Buffer.alloc(before), Buffer.from(key)]);
    return bytes.toString('base64').slice(Math.ceil((before * 4) / 3), Math.floor((bytes.length * 4) / 3));
  });
}

/** Hides the base64 texts that hold one of `parts`, from their first character to the last. */
function hideBase64(text: string, parts: readonly string[]): string {
  // The two alphabets of base64 differ in two characters.
  const plain = text.replace(/-/g, '+').replace(/_/g, '/');
  let shown = '';
  let from = 0;
  for (;;) {
    const found = parts.map((part) => ({ at: plain.indexOf(part, from), part })).filter(({ at }) => at !== -1);
    if (found.length === 0) return shown + text.slice(from);
    const { at, part } = found.reduce((first, one) => (one.at < first.at ? one : first));
    let start = at;
    let end = at + part.length;
    while (start > from && BASE64_CHARACTER.test(plain[start - 1])) start--;
    while (end < plain.length && BASE64_CHARACTER.test(plain[end])) end++;
    while (plain[end] === '=') end++;
    shown += text.slice(from, start) + SECRET_REDACTION_SENTINEL;
    from = end;
  }
}

/** Finds a key as it is, in JSON, percent-encoded (once or twice) and in base64, also after a name and a colon. */
export function hiderOf(entered: string): Hide {
  // Blanks and line breaks around a key are not sent, so the server repeats it without them.
  const key = entered.trim();
  if (key.length < MIN_KEY_LENGTH) return (text) => text;
  const encoded = encodeURIComponent(key);
  const inJson = JSON.stringify(key).slice(1, -1);
  const parts = base64Parts(key);
  const forms = [key, inJson, JSON.stringify(inJson).slice(1, -1), encoded, encodeURIComponent(encoded), new URLSearchParams([['', key]]).toString().slice(1), ...parts.map(encodeURIComponent)];
  // `%2f` is the same as `%2F`.
  const written = [...new Set(forms)].sort((a, b) => b.length - a.length).map((form) => literally(form).replace(/%[0-9A-F]{2,4}/g, (code) => code.replace(/[A-F]/g, (digit) => `[${digit}${digit.toLowerCase()}]`)));
  const any = new RegExp(written.join('|'), 'g');
  return (text) => hideBase64(text, parts).replace(any, SECRET_REDACTION_SENTINEL);
}

/**
 * A server can repeat the key in its answer ("Invalid API key: …"), and an SDK puts the answer into its error.
 * What `provider` throws has no key in its message, stack, cause or fields. It stays the same provider.
 */
export function hideKeyInErrors<P extends LlmProvider>(provider: P, key: string): P {
  const hide = hiderOf(key);
  const streamTurn = provider.streamTurn.bind(provider);
  const complete = provider.complete.bind(provider);
  provider.streamTurn = async function* (req: LlmTurnRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    try {
      yield* streamTurn(req, signal);
    } catch (e) {
      throw hideIn(e, hide);
    }
  };
  provider.complete = async (req: LlmCompleteRequest, signal: AbortSignal) => {
    try {
      return await complete(req, signal);
    } catch (e) {
      throw hideIn(e, hide);
    }
  };
  return provider;
}

/** The same value where it has no key. An error stays the same object, so that its class still tells what happened. */
export function hideIn(value: unknown, hide: Hide, seen = new Map<object, unknown>()): unknown {
  if (typeof value === 'string') return hide(value);
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Error || types.isNativeError(value)) {
    seen.set(value, value);
    return hideInError(value, hide, seen);
  }
  // What a value has of itself inside is not copied.
  seen.set(value, '[Circular]');
  const hidden = hideInObject(value, hide, seen);
  seen.set(value, hidden);
  return hidden;
}

function hideInError(error: Error, hide: Hide, seen: Map<object, unknown>): Error {
  // `message` can also be a getter of the class, as in a DOMException.
  for (const key of new Set<string | symbol>(['message', 'stack', ...Reflect.ownKeys(error)])) {
    const before = Reflect.get(error, key) as unknown;
    const after = hideIn(before, hide, seen);
    if (after === before) continue;
    const enumerable = Object.getOwnPropertyDescriptor(error, key)?.enumerable ?? false;
    if (!Reflect.defineProperty(error, key, { value: after, writable: true, configurable: true, enumerable })) {
      // A frozen error: what cannot be cleaned does not leave.
      return Object.assign(new Error(hide(error.message)), { name: error.name });
    }
  }
  return error;
}

/** A client with a `fetch` of its own, as from the package `undici`, has another class of the same name. */
const isHeaders = (value: object): value is Headers => Object.prototype.toString.call(value) === '[object Headers]';

function hideInObject(value: object, hide: Hide, seen: Map<object, unknown>): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => hideIn(item, hide, seen));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  if (isHeaders(value)) {
    const before = [...value];
    const after = before.map(([name, text]): [string, string] => [name, hide(text)]);
    return after.some(([, text], i) => text !== before[i][1]) ? new Headers(after) : value;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    const before = Object.entries(value);
    const after = before.map(([name, item]): [string, unknown] => [hide(name), hideIn(item, hide, seen)]);
    return after.some(([name, item], i) => name !== before[i][0] || item !== before[i][1]) ? Object.fromEntries(after) : value;
  }
  // A request, a response, bytes: not ours to change. A log would show it as `inspect` does.
  const shown = ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString() : inspect(value, { depth: 6, maxStringLength: Infinity, maxArrayLength: Infinity });
  return hide(shown) === shown ? value : SECRET_REDACTION_SENTINEL;
}
