/** What the real SDKs send to someone's own server, and to the vendor. */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { apiKeyCredential, buildLlmProvider } from './provider.factory.js';

const REQUEST = { modelId: 'claude-sonnet-5-6', maxOutputTokens: 100, messages: [{ role: 'user' as const, content: [{ kind: 'text' as const, text: 'hi' }] }], effort: 'low' as const };
const asked: { headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString()));
    req.on('end', () => {
      asked.push({ headers: req.headers, body: JSON.parse(text) as Record<string, unknown> });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => void (asked.length = 0));
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const ask = async (provider: AssistProviderENUM, baseUrl: string | null) => (await buildLlmProvider({ provider, credential: apiKeyCredential('the-key', baseUrl) })).complete(REQUEST, new AbortController().signal);

it.each([AssistProviderENUM.OLLAMA, AssistProviderENUM.ANTHROPIC])('%s on an own server: the key goes out in both headers', async (provider) => {
  expect(await ask(provider, url)).toMatchObject({ text: 'Hello', usage: { inputTokens: 3, outputTokens: 2 } });
  expect(asked).toHaveLength(1);
  expect(asked[0].headers).toMatchObject({ authorization: 'Bearer the-key', 'x-api-key': 'the-key' });
});

it('Claude itself gets the key once, and nothing that its API version refuses', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (_url: unknown, init?: RequestInit) => real(url, { ...init, signal: null });
  try {
    await ask(AssistProviderENUM.ANTHROPIC, null);
  } finally {
    globalThis.fetch = real;
  }
  expect(asked[0].headers).toMatchObject({ authorization: 'Bearer the-key', 'anthropic-version': '2026-10-21' });
  expect(asked[0].headers).not.toHaveProperty('x-api-key');
  for (const name of ['temperature', 'top_p', 'top_k']) expect(asked[0].body).not.toHaveProperty(name);
});
