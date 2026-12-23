import { EvalSvcProbe } from './evalSvc.probe.js';

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv, EVAL_SVC_BASE_URL: 'http://eval-svc:3002' };
  globalThis.fetch = jest.fn();
});

afterEach(() => {
  process.env = originalEnv;
  (globalThis.fetch as jest.Mock).mockReset();
});

function mockFetch(status: number): void {
  (globalThis.fetch as jest.Mock).mockResolvedValue({ status, ok: status >= 200 && status < 300 });
}

describe('EvalSvcProbe', () => {
  it('returns up on 200', async () => {
    mockFetch(200);
    const p = new EvalSvcProbe();
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
  });

  it('returns down on 500', async () => {
    mockFetch(500);
    const p = new EvalSvcProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/500/);
  });

  it('returns unknown when EVAL_SVC_BASE_URL is not set', async () => {
    delete process.env.EVAL_SVC_BASE_URL;
    const p = new EvalSvcProbe();
    const r = await p.probe();
    expect(r.status).toBe('unknown');
    expect(r.errorSummary).toMatch(/EVAL_SVC_BASE_URL/);
  });

  it('returns down with truncated errorSummary when fetch throws', async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValue(new Error('word '.repeat(50)));
    const p = new EvalSvcProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });
});
