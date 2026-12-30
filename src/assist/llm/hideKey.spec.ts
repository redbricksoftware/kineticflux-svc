/** A server that repeats the key: no error of a provider has it, in no form. With the real SDKs. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { jest } from '@jest/globals';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { hideIn, hiderOf } from './hideKey.js';
import { apiKeyCredential, buildLlmProvider } from './provider.factory.js';
import { LlmResponseError, type LlmProvider } from './types.js';
import { slowness } from '../../../test/helpers/cpuSeconds.js';

/** Looks like the key of no vendor, so that no pattern finds it. */
const KEY = 'own/Gateway+key?2026&x=1';
const FORMS: [string, string][] = [
  ['as it is', KEY],
  ['percent-encoded', encodeURIComponent(KEY)],
  ['percent-encoded in small letters', encodeURIComponent(KEY).replace(/%../g, (code) => code.toLowerCase())],
  ['percent-encoded twice', encodeURIComponent(encodeURIComponent(KEY))],
  ['in base64', Buffer.from(KEY).toString('base64')],
  ...['u', 'me', 'user', 'user:'].map((name): [string, string] => [`in base64 after "${name}"`, Buffer.from(name + KEY + '!').toString('base64')]),
  ['in base64url', Buffer.from(`me:${KEY}`).toString('base64url')],
  ['in base64, percent-encoded', encodeURIComponent(Buffer.from(KEY).toString('base64'))],
  ['as JSON in JSON', JSON.stringify(JSON.stringify({ KEY }))],
];
const shown = (error: unknown): string => inspect(error, { depth: 12, showHidden: true, maxStringLength: Infinity }) + String((error as Error).stack) + JSON.stringify(error);
const expectNoKey = (error: unknown): void => {
  for (const [, form] of FORMS) expect(shown(error)).not.toContain(form.replace(/=+$/, ''));
  expect(shown(error)).not.toContain('Gateway');
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  jest.restoreAllMocks();
});
const REQUEST = { modelId: 'm', maxOutputTokens: 100, messages: [{ role: 'user' as const, content: [{ kind: 'text' as const, text: 'hi' }] }], effort: 'low' as const };
const respond = (status: number, body: unknown, type = 'application/json'): void => {
  globalThis.fetch = () => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type, 'x-repeated': encodeURIComponent(KEY) } }));
};
const failed = (call: Promise<unknown>): Promise<Error & Record<string, unknown>> =>
  call.then(
    () => {
      throw new Error('should have failed');
    },
    (e: Error & Record<string, unknown>) => e,
  );
const readAll = async (events: AsyncIterable<unknown>): Promise<void> => {
  for await (const event of events) void event;
};
const complete = (llm: LlmProvider, signal = new AbortController().signal) => failed(llm.complete(REQUEST, signal));
const stream = (llm: LlmProvider, signal = new AbortController().signal) => failed(readAll(llm.streamTurn({ ...REQUEST, system: { text: 'x', cacheable: false }, tools: [] }, signal)));

describe.each([AssistProviderENUM.ANTHROPIC, AssistProviderENUM.OLLAMA, AssistProviderENUM.OPENAI])('%s', (provider) => {
  const build = () => buildLlmProvider({ provider, credential: apiKeyCredential(KEY, null) }, { maxRetries: 0 });

  it.each(FORMS)('a refusal that repeats the key %s', async (_how, form) => {
    respond(401, { type: 'error', error: { type: 'authentication_error', message: `Invalid key: ${form} (ask your administrator)` } });
    for (const error of [await complete(await build()), await stream(await build())]) {
      expect(error.status).toBe(401);
      expect(error.constructor.name).toBe('AuthenticationError');
      expect(error.message).toContain('[REDACTED]');
      expect(error.message).toContain('ask your administrator');
      expectNoKey(error);
    }
  });

  it('a failed connection, and a cancelled call', async () => {
    globalThis.fetch = () => Promise.reject(new TypeError('fetch failed', { cause: new Error(`no route for ${KEY}`) }));
    for (const error of [await complete(await build()), await stream(await build())]) {
      expect(shown(error)).toContain('no route for [REDACTED]');
      expectNoKey(error);
    }
    const run = new AbortController();
    globalThis.fetch = () => {
      run.abort();
      return Promise.reject(Object.assign(new Error(`stopped with ${KEY}`), { name: 'AbortError' }));
    };
    const error = await complete(await build(), run.signal);
    expect(error.constructor.name).toBe('APIUserAbortError');
    expectNoKey(error);
  });
});

it('OpenAI: an answer that failed keeps its class and its usage', async () => {
  // The SDK takes `fetch` when it is built.
  const build = () => buildLlmProvider({ provider: AssistProviderENUM.OPENAI, credential: apiKeyCredential(KEY, null) }, { maxRetries: 0 });
  const response = { id: 'r', object: 'response', status: 'failed', output: [], error: { message: `no access with ${KEY}` }, usage: { input_tokens: 3, output_tokens: 2 } };
  respond(200, response);
  const error = await complete(await build());
  expect(error).toBeInstanceOf(LlmResponseError);
  expect(error).toMatchObject({ message: 'OpenAI Responses failed: no access with [REDACTED]', usage: { inputTokens: 3, outputTokens: 2 } });

  respond(200, `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response })}\n\n`, 'text/event-stream');
  expect((await stream(await build())).message).toBe('OpenAI Responses stream response.failed: no access with [REDACTED]');
});

it.each([AssistProviderENUM.ANTHROPIC, AssistProviderENUM.OPENAI])('%s on an own server: the key was entered with a line break, and the headers stay headers', async (provider) => {
  const own = createServer((req, res) => {
    const got = String(req.headers.authorization).replace('Bearer ', '');
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'x-repeated': got }).end(JSON.stringify({ error: { message: `Invalid key: ${got}.` } }));
  });
  await new Promise<void>((resolve) => own.listen(0, '127.0.0.1', resolve));
  try {
    const credential = apiKeyCredential(`${KEY}\n`, `http://127.0.0.1:${(own.address() as AddressInfo).port}`);
    const error = await complete(await buildLlmProvider({ provider, credential }, { maxRetries: 0 }));
    expect(error.status).toBe(429);
    expect(error.message).toContain('Invalid key: [REDACTED].');
    expect((error.headers as Headers).get('retry-after')).toBe('7');
    expectNoKey(error);
  } finally {
    own.close();
  }
});

it('Claude: an error in the middle of the stream', async () => {
  respond(200, `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `busy, ${KEY}` } })}\n\n`, 'text/event-stream');
  const error = await stream(await buildLlmProvider({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCredential(KEY, null) }, { maxRetries: 0 }));
  expect(error.message).toContain('busy, [REDACTED]');
  expectNoKey(error);
});

describe('hiderOf', () => {
  it('leaves other text as it is, and hides nothing for a key that is too short for one', () => {
    const text = `100% sure, %zz ${Buffer.from('nothing to hide here').toString('base64')} a+b c%2Bd ollama`;
    expect(hiderOf(KEY)(text)).toBe(text);
    for (const key of ['', '        ', 'none', 'a+b', 'ollama']) expect(hiderOf(key)(text)).toBe(text);
  });

  it('finds a key more than once, and at the start and the end', () => {
    expect(hiderOf(KEY)(`${KEY} ${KEY}${KEY} ${Buffer.from(KEY).toString('base64')} ${KEY}`)).toBe('[REDACTED] [REDACTED][REDACTED] [REDACTED] [REDACTED]');
  });

  it('takes time in proportion to the text', () => {
    const started = process.cpuUsage().user;
    hiderOf(KEY)('a'.repeat(4_000_000));
    hiderOf('a'.repeat(40) + 'b')('a'.repeat(1_000_000));
    expect((process.cpuUsage().user - started) / 1000).toBeLessThan(3000 * slowness());
  });
});

describe('hideIn', () => {
  const hide = hiderOf(KEY);

  it('leaves an error without the key as it is, with all that it carries', () => {
    const cause = { headers: new Headers({ 'retry-after': '3' }), list: [1, { a: 'b' }], at: new Date(0) };
    const error = new Error('no', { cause });
    const { stack } = error;
    expect(hideIn(error, hide)).toBe(error);
    expect(error.cause).toBe(cause);
    expect(error.stack).toBe(stack);
  });

  it('goes through causes, lists, headers, bytes and other objects, and ends on a cycle', () => {
    class Call {
      constructor(readonly auth: string) {}
    }
    const body: Record<string, unknown> = { [KEY]: 1, deep: [{ text: KEY }] };
    body['self'] = body;
    const inner = Object.assign(new Error(KEY), { body, call: new Call(KEY), bytes: Buffer.from(KEY), headers: new Headers({ 'x-key': KEY, 'retry-after': '3' }), other: new Call('fine') });
    const outer = new AggregateError([inner, KEY], 'failed', { cause: inner });
    Object.assign(inner, { cause: outer });
    expect(hideIn(outer, hide)).toBe(outer);
    expectNoKey(outer);
    expect(inner.headers.get('retry-after')).toBe('3');
    expect(inner.other).toEqual(new Call('fine'));
    expect(inner.call).toBe('[REDACTED]');
  });

  it('cleans what cannot be written to: the message of a DOMException, and a frozen error', () => {
    const abort = hideIn(new DOMException(`stopped ${KEY}`, 'AbortError'), hide) as Error;
    expect([abort.name, abort.message]).toEqual(['AbortError', 'stopped [REDACTED]']);
    const frozen = hideIn(Object.freeze(Object.assign(new Error(KEY), { name: 'Frozen' })), hide) as Error;
    expect([frozen.name, frozen.message]).toEqual(['Frozen', '[REDACTED]']);
    expectNoKey(frozen);
  });
});
