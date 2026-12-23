import { TokenSvcDbProbe } from './tokenSvcDb.probe.js';

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv, TOKEN_SVC_BASE_URL: 'http://token-svc:3001' };
  globalThis.fetch = jest.fn();
});

afterEach(() => {
  process.env = originalEnv;
  (globalThis.fetch as jest.Mock).mockReset();
});

function mockFetch(status: number, body?: string): void {
  (globalThis.fetch as jest.Mock).mockResolvedValue({
    status,
    ok: status >= 200 && status < 300,
    text: jest.fn().mockResolvedValue(body ?? ''),
  });
}

describe('TokenSvcDbProbe', () => {
  it('returns up on 200', async () => {
    mockFetch(200);
    const p = new TokenSvcDbProbe();
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
  });

  it('returns down on 503 with response body in errorSummary', async () => {
    mockFetch(503, 'db unreachable');
    const p = new TokenSvcDbProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/db unreachable/);
  });

  it('returns down on 503 with http status when body is empty', async () => {
    mockFetch(503, '');
    const p = new TokenSvcDbProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/503/);
  });

  it('returns unknown when TOKEN_SVC_BASE_URL is not set', async () => {
    delete process.env.TOKEN_SVC_BASE_URL;
    const p = new TokenSvcDbProbe();
    const r = await p.probe();
    expect(r.status).toBe('unknown');
    expect(r.errorSummary).toMatch(/TOKEN_SVC_BASE_URL/);
  });

  it('returns down with truncated errorSummary when fetch throws', async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValue(new Error('word '.repeat(50)));
    const p = new TokenSvcDbProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });
});
