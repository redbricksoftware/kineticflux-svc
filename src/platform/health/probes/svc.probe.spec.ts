import { SvcProbe } from './svc.probe.js';

const originalEnv = process.env;

let fetchMock: jest.Mock<Promise<{ status: number; ok: boolean }>, [string]>;

beforeEach(() => {
  process.env = { ...originalEnv, PORT: '3000' };
  fetchMock = jest.fn<Promise<{ status: number; ok: boolean }>, [string]>();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  process.env = originalEnv;
  fetchMock.mockReset();
});

function mockFetch(status: number): void {
  fetchMock.mockResolvedValue({ status, ok: status >= 200 && status < 300 });
}

describe('SvcProbe', () => {
  it('returns up on 200', async () => {
    mockFetch(200);
    const p = new SvcProbe();
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
  });

  it('returns down on 500', async () => {
    mockFetch(500);
    const p = new SvcProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/500/);
  });

  it('uses default port 3000 when PORT is not set', async () => {
    delete process.env.PORT;
    mockFetch(200);
    const p = new SvcProbe();
    const r = await p.probe();
    expect(r.status).toBe('up');
    const fetchCall = fetchMock.mock.calls[0][0];
    expect(fetchCall).toContain(':3000/health');
  });

  it('returns down with truncated errorSummary when fetch throws', async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValue(new Error('word '.repeat(50)));
    const p = new SvcProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });
});
