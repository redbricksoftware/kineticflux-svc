import { VaultProbe } from './vault.probe.js';

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv, VAULT_ADDR: 'http://vault:8200' };
  globalThis.fetch = jest.fn();
});

afterEach(() => {
  process.env = originalEnv;
  (globalThis.fetch as jest.Mock).mockReset();
});

function mockFetch(status: number): void {
  (globalThis.fetch as jest.Mock).mockResolvedValue({ status, ok: status >= 200 && status < 300 });
}

describe('VaultProbe', () => {
  it('returns up on 200 (active)', async () => {
    mockFetch(200);
    const p = new VaultProbe();
    const r = await p.probe();
    expect(r.status).toBe('up');
    expect(r.detail?.httpStatus).toBe(200);
  });

  it('returns up on 429 (standby)', async () => {
    mockFetch(429);
    const p = new VaultProbe();
    const r = await p.probe();
    expect(r.status).toBe('up');
    expect(r.detail?.httpStatus).toBe(429);
  });

  it('returns down on 503 (sealed)', async () => {
    mockFetch(503);
    const p = new VaultProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/503/);
  });

  it('returns down when VAULT_ADDR is not set', async () => {
    delete process.env.VAULT_ADDR;
    const p = new VaultProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary).toMatch(/VAULT_ADDR/);
  });

  it('returns down with truncated errorSummary when fetch throws', async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValue(new Error('word '.repeat(50)));
    const p = new VaultProbe();
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });
});
