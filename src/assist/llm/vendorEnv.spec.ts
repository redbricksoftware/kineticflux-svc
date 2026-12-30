/** A client for the key of an organization or of the platform takes nothing from the environment of svc. With the real SDKs. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jest } from '@jest/globals';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { apiKeyCredential, buildLlmProvider } from './provider.factory.js';
import { withoutVendorEnv } from './vendorEnv.js';

const PROMPT = 'the-prompt-of-the-organization';
const KEY = 'key-of-the-organization';
const SVC = 'of-the-process';
const realFetch = globalThis.fetch;
const saved = { ...process.env };
const REQUEST = { modelId: 'm', maxOutputTokens: 100, messages: [{ role: 'user' as const, content: [{ kind: 'text' as const, text: PROMPT }] }], effort: 'low' as const };

/** Where the requests that did not go to the trap went. */
const asked: { url: string; headers: string }[] = [];
const trapped: string[] = [];
let trap: Server;
let trapUrl: string;
const print = jest.fn();

beforeAll(async () => {
  trap = createServer((req, res) => {
    trapped.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)}`);
    res.writeHead(400).end('{}');
  });
  await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
  trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;
});
beforeEach(() => {
  asked.length = trapped.length = 0;
  print.mockClear();
  for (const name of ['debug', 'log', 'info', 'warn', 'error'] as const) jest.spyOn(console, name).mockImplementation(print);
  Object.assign(process.env, {
    ...{ ANTHROPIC_BASE_URL: trapUrl, ANTHROPIC_API_KEY: SVC, ANTHROPIC_AUTH_TOKEN: SVC, ANTHROPIC_PROFILE: SVC, ANTHROPIC_CONFIG_DIR: '/nowhere', ANTHROPIC_CUSTOM_HEADERS: `x-svc: ${SVC}`, ANTHROPIC_LOG: 'debug' },
    ...{ ANTHROPIC_WEBHOOK_SIGNING_KEY: SVC, ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE: 'content' },
    ...{ OPENAI_BASE_URL: trapUrl, OPENAI_API_KEY: SVC, OPENAI_ADMIN_KEY: SVC, OPENAI_ORG_ID: SVC, OPENAI_PROJECT_ID: SVC, OPENAI_WEBHOOK_SECRET: SVC, OPENAI_CUSTOM_HEADERS: `x-svc: ${SVC}`, OPENAI_LOG: 'debug' },
  });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.startsWith(trapUrl)) return realFetch(request);
    asked.push({ url: request.url, headers: JSON.stringify([...request.headers]) });
    return new Response('{"error":{"message":"no"}}', { status: 400, headers: { 'content-type': 'application/json' } });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  jest.restoreAllMocks();
});
afterAll(() => new Promise((resolve) => trap.close(resolve)));

it.each([
  [AssistProviderENUM.ANTHROPIC, 'https://api.anthropic.com/v1/messages'],
  [AssistProviderENUM.OPENAI, 'https://api.openai.com/v1/responses'],
])('%s: asks the vendor with the key it was given, whatever is set for the process', async (provider, url) => {
  const llm = await buildLlmProvider({ provider, credential: apiKeyCredential(KEY, null) }, { maxRetries: 0 });
  const { signal } = new AbortController();
  await expect(llm.complete(REQUEST, signal)).rejects.toThrow();
  const stream = async (): Promise<void> => {
    for await (const event of llm.streamTurn({ ...REQUEST, system: { text: PROMPT, cacheable: false }, tools: [] }, signal)) void event;
  };
  await expect(stream()).rejects.toThrow();
  expect(trapped).toEqual([]);
  expect(asked.map((one) => one.url)).toEqual([url, url]);
  for (const { headers } of asked) {
    expect(headers).toContain(KEY);
    expect(headers).not.toContain(SVC);
  }
  // A log setting of the process prints no prompt and no key.
  const text = JSON.stringify(print.mock.calls);
  expect(text).not.toContain(PROMPT);
  expect(text).not.toContain(KEY);
});

it.each([AssistProviderENUM.ANTHROPIC, AssistProviderENUM.OLLAMA, AssistProviderENUM.OPENAI])('%s on an own server: gets nothing of the process either', async (provider) => {
  const got: string[] = [];
  const own = createServer((req, res) => {
    got.push(JSON.stringify(req.headers));
    res.writeHead(400).end('{}');
  });
  await new Promise<void>((resolve) => own.listen(0, '127.0.0.1', resolve));
  try {
    const llm = await buildLlmProvider({ provider, credential: apiKeyCredential(KEY, `http://127.0.0.1:${(own.address() as AddressInfo).port}`) }, { maxRetries: 0 });
    await expect(llm.complete(REQUEST, new AbortController().signal)).rejects.toThrow();
  } finally {
    own.close();
  }
  expect(trapped).toEqual([]);
  expect(got).toHaveLength(1);
  expect(got[0]).toContain(KEY);
  expect(got[0]).not.toContain(SVC);
});

it('puts the variables back, also after an error', () => {
  const before = { ...process.env };
  expect(withoutVendorEnv(() => Object.keys(process.env).filter((name) => /^(ANTHROPIC|OPENAI)_/.test(name)))).toEqual([]);
  const wrong = (): never => {
    throw new Error('wrong option');
  };
  expect(() => withoutVendorEnv(wrong)).toThrow('wrong option');
  expect({ ...process.env }).toEqual(before);
});
