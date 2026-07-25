import { jest as jestEsm } from '@jest/globals';

// Mock shared-dto's assertPublicUrlAsync so we can observe whether the dev gate
// calls it. isDeployedEnv is the REAL module (reads process.env.NODE_ENV).
const assertPublicUrlAsyncMock = jestEsm.fn<(url: string, field: string) => Promise<void>>().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync: assertPublicUrlAsyncMock,
  assertPublicUrlSync: jest.fn(),
}));

const { assertAssistBaseUrlAllowed } = await import('./assertAssistBaseUrl.js');

describe('assertAssistBaseUrlAllowed (ASSIST-OLLAMA-LOCAL)', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  beforeEach(() => {
    assertPublicUrlAsyncMock.mockReset();
    assertPublicUrlAsyncMock.mockResolvedValue(undefined);
  });
  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
  });

  for (const env of ['development', 'test']) {
    it(`SKIPS the public-URL check in a non-deployed env (NODE_ENV=${env})`, async () => {
      process.env.NODE_ENV = env;
      await expect(assertAssistBaseUrlAllowed('http://localhost:11434')).resolves.toBeUndefined();
      expect(assertPublicUrlAsyncMock).not.toHaveBeenCalled();
    });
  }

  for (const env of ['production', 'staging']) {
    it(`ENFORCES the public-URL check in a deployed env (NODE_ENV=${env})`, async () => {
      process.env.NODE_ENV = env;
      await assertAssistBaseUrlAllowed('https://ollama.example.com:11434');
      expect(assertPublicUrlAsyncMock).toHaveBeenCalledWith('https://ollama.example.com:11434', 'baseUrl');
    });

    it(`propagates a rejection from the public-URL check in a deployed env (NODE_ENV=${env})`, async () => {
      process.env.NODE_ENV = env;
      assertPublicUrlAsyncMock.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
      await expect(assertAssistBaseUrlAllowed('http://169.254.169.254')).rejects.toThrow(/host not allowed/i);
    });
  }

  // SVC-SEC-009: isDeployedEnv() was inverted from a fail-open denylist to a
  // fail-safe allowlist — relaxation now requires an EXPLICIT NODE_ENV of
  // 'development'/'test'. An UNSET NODE_ENV used to fall into the dev-relaxed
  // branch (this was the exact vulnerability: "an unset/misspelled NODE_ENV
  // re-enables the SSRF dev carve-out"); it must now enforce the public-URL
  // check like production/staging, not skip it.
  it('[SVC-SEC-009] ENFORCES the public-URL check when NODE_ENV is unset (was the fail-open gap)', async () => {
    delete process.env.NODE_ENV;
    await assertAssistBaseUrlAllowed('https://ollama.example.com:11434');
    expect(assertPublicUrlAsyncMock).toHaveBeenCalledWith('https://ollama.example.com:11434', 'baseUrl');
  });
});
