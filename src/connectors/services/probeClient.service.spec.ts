import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { PROBE_BUSY_REASON, PROBE_TOKEN_ENV, PROBE_UNAVAILABLE_REASON, PROBE_URL_ENV, ProbeClientService } from './probeClient.service.js';

describe('ProbeClientService', () => {
  const savedUrl = process.env[PROBE_URL_ENV];
  const savedToken = process.env[PROBE_TOKEN_ENV];
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    if (savedUrl === undefined) delete process.env[PROBE_URL_ENV];
    else process.env[PROBE_URL_ENV] = savedUrl;
    if (savedToken === undefined) delete process.env[PROBE_TOKEN_ENV];
    else process.env[PROBE_TOKEN_ENV] = savedToken;
    globalThis.fetch = originalFetch;
  });

  it('returns clear non-credential-rejection message when unconfigured', async () => {
    delete process.env[PROBE_URL_ENV];
    delete process.env[PROBE_TOKEN_ENV];
    const svc = new ProbeClientService();
    const res = await svc.runTest('stripe', { apiKey: 'sk_secret' }, 'org-1');
    expect(res.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(res.reason).toBe(PROBE_UNAVAILABLE_REASON);
    expect(res.reason).toMatch(/credentials were not rejected/i);
  });

  it('refuses plain http to a non-loopback host', async () => {
    process.env[PROBE_URL_ENV] = 'http://probe.internal.example:8090';
    process.env[PROBE_TOKEN_ENV] = 'probe-secret';
    const svc = new ProbeClientService();
    const res = await svc.runTest('stripe', { apiKey: 'sk_secret' });
    expect(res.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(res.reason).toBe(PROBE_UNAVAILABLE_REASON);
  });

  it('maps unreachable fetch errors to unavailable message without echoing secrets', async () => {
    process.env[PROBE_URL_ENV] = 'http://127.0.0.1:1';
    process.env[PROBE_TOKEN_ENV] = 'probe-secret';
    globalThis.fetch = () => Promise.reject(new Error('ECONNREFUSED'));
    const svc = new ProbeClientService();
    const res = await svc.runTest('stripe', { apiKey: 'sk_super_secret' }, 'org-1');
    expect(res.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(res.reason).toBe(PROBE_UNAVAILABLE_REASON);
    expect(JSON.stringify(res)).not.toContain('sk_super_secret');
  });

  it('maps 404, 405, 429, and 200 ok/fail responses accurately', async () => {
    process.env[PROBE_URL_ENV] = 'http://127.0.0.1:8090';
    process.env[PROBE_TOKEN_ENV] = 'probe-secret';
    const svc = new ProbeClientService();

    globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    await expect(svc.runTest('unknown', {})).rejects.toThrow(NotFoundException);

    globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({}), { status: 405 }));
    await expect(svc.runTest('discord', {})).rejects.toThrow(MethodNotAllowedException);

    globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({}), { status: 429 }));
    expect(await svc.runTest('stripe', {})).toMatchObject({ status: CredentialTestStatusENUM.FAILED, reason: PROBE_BUSY_REASON });

    globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ ok: true, durationMs: 42 }), { status: 200 }));
    expect(await svc.runTest('stripe', {})).toEqual({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 42 });

    globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ ok: false, durationMs: 17, reason: 'Invalid API key' }), { status: 200 }));
    expect(await svc.runTest('stripe', {})).toEqual({ status: CredentialTestStatusENUM.FAILED, durationMs: 17, reason: 'Invalid API key' });
  });

  it('lists the models of an Ollama server, and says why it cannot', async () => {
    process.env[PROBE_URL_ENV] = 'http://127.0.0.1:8090';
    process.env[PROBE_TOKEN_ENV] = 'probe-secret';
    const svc = new ProbeClientService();
    const sent: unknown[] = [];
    const answer = (body: unknown) => {
      globalThis.fetch = (_url, init) => {
        sent.push(JSON.parse(init?.body as string));
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      };
    };
    answer({ ok: true, durationMs: 3, models: ['llama3.2:latest', 7] });
    expect(await svc.ollamaModels('https://ollama.example.com', 'org-1')).toEqual(['llama3.2:latest']);
    expect(sent).toEqual([{ vendor: 'ollama', fields: { baseUrl: 'https://ollama.example.com' }, organizationId: 'org-1' }]);
    expect(await svc.runTest('ollama', {})).toEqual({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 3 });
    answer({ ok: true, durationMs: 3 });
    expect(await svc.ollamaModels('https://ollama.example.com', 'org-1')).toEqual([]);
    answer({ ok: false, durationMs: 3, reason: 'Unable to reach Ollama' });
    await expect(svc.ollamaModels('https://ollama.example.com', 'org-1')).rejects.toThrow('Unable to reach Ollama');
  });

  it('sends the credentials to no other address when the answer is a redirect', async () => {
    const asked: string[] = [];
    const other = createServer((req, res) => {
      asked.push(req.url ?? '');
      res.end('{"ok":true}');
    });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    const first = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/elsewhere` }).end();
    });
    await new Promise<void>((done) => first.listen(0, '127.0.0.1', done));
    try {
      process.env[PROBE_URL_ENV] = `http://127.0.0.1:${(first.address() as AddressInfo).port}`;
      process.env[PROBE_TOKEN_ENV] = 'probe-secret';
      expect(await new ProbeClientService().runTest('stripe', { apiKey: 'k' })).toMatchObject({ status: CredentialTestStatusENUM.FAILED, reason: PROBE_UNAVAILABLE_REASON });
      expect(asked).toEqual([]);
    } finally {
      first.close();
      other.close();
    }
  });
});
