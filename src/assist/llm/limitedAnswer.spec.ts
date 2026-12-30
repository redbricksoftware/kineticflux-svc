import { createServer, type RequestListener, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { AnthropicProvider } from './anthropic.provider.js';
import { limitAnswer, ModelAnswerError, STREAMED_ANSWER, WHOLE_ANSWER, withLimitedAnswers } from './limitedAnswer.js';
import { OpenAiProvider } from './openai.provider.js';
import { BytePool } from '../../shared/bytePool.js';
import type { LlmProvider } from './types.js';

const MB = 1024 * 1024;
const REQUEST = { modelId: 'm', system: { text: 's', cacheable: false }, messages: [], tools: [], maxOutputTokens: 100, effort: 'low' as const };

/** An answer that goes on for as long as it is read. */
function endless(type: string, piece: string): { answer: Response; sent: () => number; isCancelled: () => boolean } {
  let sent = 0;
  let isCancelled = false;
  const bytes = Buffer.from(piece);
  const body = new ReadableStream<Uint8Array>({
    pull: (c) => {
      sent += bytes.length;
      c.enqueue(new Uint8Array(bytes));
    },
    cancel: () => void (isCancelled = true),
  });
  return { answer: new Response(body, { headers: { 'content-type': type } }), sent: () => sent, isCancelled: () => isCancelled };
}
const answerOf = (text: string, type = 'application/json') => new Response(text, { status: 201, headers: { 'content-type': type, 'x-a': 'b' } });
const EVENTS = 'text/event-stream; charset=utf-8';

describe('limitAnswer', () => {
  it('leaves an ordinary answer as it is', async () => {
    const answer = await limitAnswer(answerOf('{"a":[1,2]}'));
    expect([answer.status, answer.headers.get('x-a'), await answer.json()]).toEqual([201, 'b', { a: [1, 2] }]);
    const events = 'event: a\ndata: {"b":1}\n\n'.repeat(1000);
    expect(await (await limitAnswer(answerOf(events, EVENTS))).text()).toBe(events);
  });

  it.each([
    ['a whole answer', 'application/json', WHOLE_ANSWER],
    ['a stream of small events', EVENTS, STREAMED_ANSWER],
  ])('ends %s that does not end, soon after the limit, and cuts the sender off', async (_what, type, limits) => {
    const { answer, sent, isCancelled } = endless(type, `data: "${'x'.repeat(60_000)}"\n\n`);
    await expect((await limitAnswer(answer)).text()).rejects.toThrow(`more than ${limits.bytes / MB} MB`);
    expect(sent()).toBeLessThan(limits.bytes + MB);
    expect(isCancelled()).toBe(true);
  });

  it('ends one event that does not end', async () => {
    const { answer, sent } = endless(EVENTS, 'x'.repeat(60_000));
    await expect((await limitAnswer(answer)).text()).rejects.toThrow('a part of it has more than 4 MB');
    expect(sent()).toBeLessThan(5 * MB);
  });

  it.each([
    ['of a whole answer', answerOf(`[${'[],'.repeat(150_000)}1]`)],
    ['of one event', answerOf(`data: [${'[],'.repeat(80_000)}1]\n\n`, EVENTS)],
    ['in the arguments of a tool', answerOf(`data: "${'[],'.repeat(80_000)}"\n\n`.repeat(5), EVENTS)],
  ])('refuses too many values %s before they are parsed', async (_what, answer) => {
    await expect((await limitAnswer(answer)).text()).rejects.toThrow('too many values');
  });

  it('allows many events with few values each', async () => {
    const events = 'data: {"a":1,"b":2}\n\n'.repeat(60_000);
    await expect((await limitAnswer(answerOf(events, EVENTS))).text()).resolves.toHaveLength(events.length);
  });

  it('ends an answer that takes too long', async () => {
    const quiet = new Response(new ReadableStream({}), { headers: { 'content-type': 'application/json' } });
    await expect((await limitAnswer(quiet, { ...WHOLE_ANSWER, withinMs: 50 })).text()).rejects.toThrow(ModelAnswerError);
  });

  it('keeps all answers together within their room, and gives it back', async () => {
    const pool = new BytePool({ bytes: 1_000 });
    const limits = WHOLE_ANSWER;
    const { answer } = endless('application/json', 'x'.repeat(300));
    const large = (await limitAnswer(answer, limits, pool)).text().catch((err: Error) => err.message);
    await new Promise((r) => setTimeout(r, 20));
    // It does not fit beside the other, which has more and gives way.
    expect(await (await limitAnswer(answerOf('x'.repeat(200)), limits, pool)).text()).toHaveLength(200);
    expect(await large).toContain('too many answers');
    expect(pool.bytesInUse).toBe(0);
    const abandoned = endless('application/json', 'x'.repeat(300));
    const reader = (await limitAnswer(abandoned.answer, limits, pool)).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(abandoned.isCancelled()).toBe(true);
    expect(pool.bytesInUse).toBe(0);
  });
});

describe('the providers with a server that does not behave', () => {
  let server: Server;
  const serve = async (listener: RequestListener): Promise<string> => {
    server = createServer(listener).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  /** Sends the same for as long as the connection takes it. */
  const forEver =
    (type: string, piece: string): RequestListener =>
    (_req, res) => {
      res.writeHead(200, { 'content-type': type }).on('error', () => {});
      const more = (): void => {
        while (!res.destroyed && res.write(piece));
      };
      res.on('drain', more);
      more();
    };
  const providers = (baseURL: string): Array<[string, LlmProvider]> => {
    const options = { apiKey: 'k', baseURL, maxRetries: 0, fetch: withLimitedAnswers(fetch) };
    return [
      ['anthropic', new AnthropicProvider(new Anthropic(options), 'ollama')],
      ['openai', new OpenAiProvider(new OpenAI(options))],
    ];
  };

  it('ends a single answer', async () => {
    const url = await serve(forEver('application/json', ' '.repeat(60_000)));
    for (const [, provider] of providers(url)) await expect(provider.complete(REQUEST, new AbortController().signal)).rejects.toThrow(/MB/);
  }, 20_000);

  it('ends a stream', async () => {
    const url = await serve(forEver(EVENTS, `event: ping\ndata: {"type":"ping","x":"${'x'.repeat(60_000)}"}\n\n`));
    for (const [, provider] of providers(url)) {
      const all = async (): Promise<void> => {
        for await (const _ of provider.streamTurn(REQUEST, new AbortController().signal));
      };
      await expect(all()).rejects.toThrow(/MB/);
    }
  }, 20_000);
});
