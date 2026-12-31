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
});
