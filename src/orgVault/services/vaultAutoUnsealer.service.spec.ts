import { Test, TestingModule } from '@nestjs/testing';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { VaultAutoUnsealerService } from './vaultAutoUnsealer.service.js';

describe('VaultAutoUnsealerService', () => {
  let svc: VaultAutoUnsealerService;
  let tmpFile: string;
  let prevNodeEnv: string | undefined;
  let prevVaultAddr: string | undefined;
  let prevInitFile: string | undefined;
  let fetchMock: jest.SpyInstance;

  beforeEach(async () => {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [VaultAutoUnsealerService],
    }).compile();
    svc = mod.get(VaultAutoUnsealerService);

    prevNodeEnv = process.env.NODE_ENV;
    prevVaultAddr = process.env.VAULT_ADDR;
    prevInitFile = process.env.KF_VAULT_INIT_FILE;
    process.env.NODE_ENV = 'development';
    process.env.VAULT_ADDR = 'http://127.0.0.1:8200';

    tmpFile = path.join(os.tmpdir(), `vault-init-${Date.now()}-${Math.random()}.json`);
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
    process.env.VAULT_ADDR = prevVaultAddr;
    if (prevInitFile === undefined) delete process.env.KF_VAULT_INIT_FILE;
    else process.env.KF_VAULT_INIT_FILE = prevInitFile;
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
    fetchMock.mockRestore();
  });

  function mockFetchSealed(): void {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/v1/sys/seal-status')) {
        return Promise.resolve(new Response(JSON.stringify({ sealed: true, initialized: true }), { status: 200 }));
      }
      if (url.endsWith('/v1/sys/unseal') && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ sealed: false }), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });
  }

  it('no-ops in production regardless of env state', async () => {
    process.env.NODE_ENV = 'production';
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc123'] }));

    await svc.onModuleInit();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  // SVC-SEC-014: the old gate was `NODE_ENV === 'production'`, so it stayed ACTIVE
  // under NODE_ENV=staging — a deployed env the codebase otherwise treats as
  // production-like — meaning a disk-file auto-unsealer (dev-only by design) could
  // unseal a staging Vault. Gate on isDeployedEnv() (prod + staging) instead.
  it('[SVC-SEC-014] no-ops in staging (a deployed env), not just production', async () => {
    process.env.NODE_ENV = 'staging';
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc123'] }));

    await svc.onModuleInit();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('[SVC-SEC-009 family] no-ops when NODE_ENV is unset — fails SAFE rather than running the dev-only unsealer', async () => {
    delete process.env.NODE_ENV;
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc123'] }));

    await svc.onModuleInit();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no-ops when VAULT_ADDR is unset', async () => {
    delete process.env.VAULT_ADDR;
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc123'] }));

    await svc.onModuleInit();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no-ops when the init file is missing', async () => {
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    // do NOT write tmpFile

    await svc.onModuleInit();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('POSTs the unseal key to /v1/sys/unseal when Vault is sealed', async () => {
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['unseal-key-from-disk'] }));
    mockFetchSealed();

    await svc.onModuleInit();

    // RES-SVC-13: both probes now carry an AbortSignal — this runs in a boot
    // hook, so a half-open socket to Vault used to stall BOOT for the OS TCP
    // timeout.
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8200/v1/sys/seal-status', expect.objectContaining({ signal: expect.anything() as unknown }));
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8200/v1/sys/unseal',
      expect.objectContaining({
        signal: expect.anything() as unknown,
        method: 'POST',
        body: JSON.stringify({ key: 'unseal-key-from-disk' }),
      }),
    );
  });

  it('skips POST when Vault is already unsealed (idempotent)', async () => {
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc'] }));
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/v1/sys/seal-status')) {
        return Promise.resolve(new Response(JSON.stringify({ sealed: false, initialized: true }), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    await svc.onModuleInit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not crash svc boot when Vault is unreachable', async () => {
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc'] }));
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(svc.onModuleInit()).resolves.toBeUndefined();
  });

  it('does not crash svc boot when the init file is malformed', async () => {
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, 'not-json-at-all');
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/v1/sys/seal-status')) {
        return Promise.resolve(new Response(JSON.stringify({ sealed: true, initialized: true }), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    await expect(svc.onModuleInit()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not crash svc boot when Vault is uninitialized', async () => {
    process.env.KF_VAULT_INIT_FILE = tmpFile;
    fs.writeFileSync(tmpFile, JSON.stringify({ keys: ['abc'] }));
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/v1/sys/seal-status')) {
        return Promise.resolve(new Response(JSON.stringify({ sealed: true, initialized: false }), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    await expect(svc.onModuleInit()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
