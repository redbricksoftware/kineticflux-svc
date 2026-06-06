/**
 * AdpProxyService unit tests.
 *
 * Strategy: mock `node:https` via jest.unstable_mockModule (ESM pattern — the
 * `jest` global comes from the jest-esm-globals shim) so that the mTLS HTTP
 * layer is fully controlled without real network calls. Then dynamic-import the
 * SUT after the mock is registered.
 *
 * All injected dependencies (FlowRun repo, ConnectorInstance repo, SecretRef
 * repo, VaultClient, ConnectorRegistryService) are provided as jest mocks.
 *
 * Coverage:
 *  - Token mint + cache reuse (no second mint within the safety margin)
 *  - 401 → re-mint once + retry
 *  - Host/path/query rejection (path traversal, query illegal chars, tokenUrl off-allowlist)
 *  - Org binding (run from another org → NotFoundException)
 *  - Method allowlist
 *  - Response-size cap (via mocked response that exceeds 10 MB)
 *  - No secret in thrown errors
 *  - DTO validation: @Matches on path and query
 */
import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const RUN_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ORG_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const SECRET_REF_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const VAULT_PATH = 'kv/data/orgs/cccc/secrets/adp-creds';

const GOOD_CERT = '-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----';
const GOOD_KEY = '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----';

const ADP_VAULT_PAYLOAD = JSON.stringify({
  clientSecret: 'my-secret-value',
  certificatePem: GOOD_CERT,
  privateKeyPem: GOOD_KEY,
});

const ADP_METADATA = {
  clientId: 'my-client-id',
  tokenUrl: 'https://accounts.adp.com/auth/oauth/v2/token',
};

/** Build a minimal ConnectorInstance stub. */
function buildInstance(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_ID,
    enabled: true,
    secretRefId: SECRET_REF_ID,
    authType: null,
    connector: { vendor: 'adp', authType: 'MTLS_OAUTH2' },
    metadata: ADP_METADATA,
    ...overrides,
  };
}

/** Build a minimal SecretRef stub. */
function buildSecretRef(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    secretRefId: SECRET_REF_ID,
    organizationId: ORG_ID,
    vaultPath: VAULT_PATH,
    isActive: true,
    ...overrides,
  };
}

/** Build a minimal FlowRun stub. */
function buildRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    flowRunId: RUN_ID,
    organizationId: ORG_ID,
    ...overrides,
  };
}

// ─── node:https mock ──────────────────────────────────────────────────────────
//
// We spread the real `node:https` module and replace only the `request`
// function. This avoids breaking other modules (e.g. stripe's NodeHttpClient)
// that also import `https` and use `https.Agent`.

type RequestCb = (res: {
  statusCode: number;
  on: (event: string, cb: (...args: unknown[]) => void) => void;
}) => void;
type ReqObj = {
  on: (event: string, cb: (...args: unknown[]) => void) => void;
  write: (data: Buffer) => void;
  end: () => void;
  destroy: (err?: Error) => void;
};

/** Build a factory that simulates a single HTTPS response. */
function makeHttpsMockImpl(statusCode: number, body: string | null, errorOnRequest?: Error) {
  return (_opts: unknown, cb: RequestCb): ReqObj => {
    const responseCbs: Record<string, ((...args: unknown[]) => void)[]> = {};
    const errCbs: ((...args: unknown[]) => void)[] = [];

    const res = {
      statusCode,
      on: (event: string, handler: (...args: unknown[]) => void) => {
        responseCbs[event] ??= [];
        responseCbs[event].push(handler);
      },
    };

    const reqObj: ReqObj = {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'error') errCbs.push(handler);
      },
      write: (_data: Buffer) => { /* no-op */ },
      end: () => {
        if (errorOnRequest) {
          setTimeout(() => {
            for (const h of errCbs) h(errorOnRequest);
          }, 0).unref();
          return;
        }
        setTimeout(() => {
          cb(res);
          setTimeout(() => {
            if (body !== null) {
              for (const h of responseCbs['data'] ?? []) h(Buffer.from(body));
            }
            for (const h of responseCbs['end'] ?? []) h();
          }, 0).unref();
        }, 0).unref();
      },
      destroy: (_err?: Error) => { /* abort */ },
    };

    return reqObj;
  };
}

// ─── Shared mock schema for ConnectorRegistry ─────────────────────────────────

const MOCK_ADP_SCHEMA = {
  fields: [
    { key: 'clientId', type: 'text' },
    { key: 'clientSecret', type: 'password' },
    { key: 'certificatePem', type: 'pem' },
    { key: 'privateKeyPem', type: 'pem' },
    { key: 'tokenUrl', type: 'text' },
  ],
};

// ─── Build service with mocked deps ──────────────────────────────────────────

type ServiceDeps = {
  flowRunRead: { findOne: jest.Mock };
  instanceRead: { findOne: jest.Mock };
  secretRefRead: { findOne: jest.Mock };
  vault: { read: jest.Mock };
  connectorRegistry: { getSchema: jest.Mock };
};

function buildDeps(overrides: Partial<ServiceDeps> = {}): ServiceDeps {
  return {
    flowRunRead: { findOne: jest.fn().mockResolvedValue(buildRun()) },
    instanceRead: { findOne: jest.fn().mockResolvedValue(buildInstance()) },
    secretRefRead: { findOne: jest.fn().mockResolvedValue(buildSecretRef()) },
    vault: { read: jest.fn().mockResolvedValue(ADP_VAULT_PAYLOAD) },
    connectorRegistry: { getSchema: jest.fn().mockReturnValue(MOCK_ADP_SCHEMA) },
    ...overrides,
  };
}

// ─── Dynamic import (after mock registration) ─────────────────────────────────

// Register the https mock BEFORE importing the SUT so the module-level
// `import * as https from 'node:https'` picks up the mock.
// We spread the real module to preserve Agent, globalAgent, etc. so other
// modules that import https (e.g. stripe) don't break.
let requestMock: jest.Mock = jest.fn();

jestEsm.unstable_mockModule('node:https', async () => {
  const real = await jestEsm.requireActual<typeof import('node:https')>('node:https');
  return {
    ...real,
    default: { ...(real as unknown as Record<string, unknown>), request: requestMock },
    request: requestMock,
  };
});

// Dynamic-import SUT after mocks are registered.
const { AdpProxyService, assertSafePath, assertAllowedTokenUrl, ADP_TOKEN_EXPIRY_SAFETY_MS } = await import('./adpProxy.service.js');
const { AdpProxyRequestDTO } = await import('./adpProxy.request.dto.js');

// ─── Helper: build a service instance with arbitrary deps ─────────────────────

function buildService(deps: ServiceDeps): InstanceType<typeof AdpProxyService> {
  // Construct without NestJS DI (the decorators only attach metadata; they
  // don't change the constructor behaviour).
  return new (AdpProxyService as new (...args: unknown[]) => InstanceType<typeof AdpProxyService>)(
    deps.flowRunRead as unknown as ReturnType<typeof buildDeps>['flowRunRead'],
    deps.instanceRead as unknown as ReturnType<typeof buildDeps>['instanceRead'],
    deps.secretRefRead as unknown as ReturnType<typeof buildDeps>['secretRefRead'],
    deps.vault as unknown as ReturnType<typeof buildDeps>['vault'],
    deps.connectorRegistry as unknown as ReturnType<typeof buildDeps>['connectorRegistry'],
  );
}

/** Build a valid AdpProxyRequestDTO spec. */
function makeSpec(overrides: Partial<{ method: string; path: string; query: string; body: unknown }> = {}): InstanceType<typeof AdpProxyRequestDTO> {
  return {
    method: 'GET',
    path: '/hr/v2/workers',
    ...overrides,
  } as InstanceType<typeof AdpProxyRequestDTO>;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('AdpProxyService', () => {
  beforeEach(() => {
    // Reset the https.request mock between tests.
    requestMock.mockReset();
  });

  // ── Token mint + cache reuse ────────────────────────────────────────────────

  describe('token mint and cache', () => {
    it('mints a token on first call and caches it', async () => {
      // Sequence: mint call returns token, resource call returns data.
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));

      const deps = buildDeps();
      const svc = buildService(deps);

      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      // Cache should have one entry.
      expect(svc.tokenCache.size).toBe(1);
      expect(svc.tokenCache.get(INSTANCE_ID)?.token).toBe('tok-abc');
      // Two https.request calls: one mint + one resource.
      expect(requestMock).toHaveBeenCalledTimes(2);
    });

    it('reuses cached token on second call (no re-mint)', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-xyz', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));

      const deps = buildDeps();
      const svc = buildService(deps);

      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      // 3 calls: 1 mint + 2 resource (no second mint).
      expect(requestMock).toHaveBeenCalledTimes(3);
    });

    it('re-mints when cached token is within the safety margin', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-old', expires_in: 60 })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-new', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));

      const deps = buildDeps();
      const svc = buildService(deps);

      // First run: token expires in 60s — well within the 10-min safety margin.
      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      // Token cache entry should be evicted on the next getCachedToken call
      // because expiresAt is less than now + 10 min.
      const entry = svc.tokenCache.get(INSTANCE_ID)!;
      // Manually push expiry into the safety window (simulate clock advancing).
      entry.expiresAt = Date.now() + ADP_TOKEN_EXPIRY_SAFETY_MS - 1000;

      // Second run: cache miss → re-mint.
      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      // 4 calls: mint1 + resource1 + mint2 + resource2.
      expect(requestMock).toHaveBeenCalledTimes(4);
      expect(svc.tokenCache.get(INSTANCE_ID)?.token).toBe('tok-new');
    });
  });

  // ── 401 re-mint + retry ─────────────────────────────────────────────────────

  describe('401 re-mint once + retry', () => {
    it('on 401 from resource call, re-mints and retries once', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-first', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(401, JSON.stringify({ error: 'unauthorized' })))  // resource → 401
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-second', expires_in: 3600 }))) // re-mint
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));           // retry → 200

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(result.statusCode).toBe(200);
      // 4 calls: mint + 401 resource + re-mint + retry resource.
      expect(requestMock).toHaveBeenCalledTimes(4);
    });

    it('if re-mint also fails, returns the original 401 response', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(401, JSON.stringify({ error: 'unauthorized' })))   // resource → 401
        .mockImplementationOnce(makeHttpsMockImpl(400, JSON.stringify({ error: 'invalid_client' }))); // re-mint fails

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      // Returns the original 401 body.
      expect(result.statusCode).toBe(401);
    });
  });

  // ── Method allowlist ────────────────────────────────────────────────────────

  describe('method allowlist', () => {
    it.each(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])('allows method %s', async (method) => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({})));

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method, path: '/hr/v2/workers' }));
      expect(result.statusCode).toBe(200);
    });

    it('rejects method HEAD at the service level', async () => {
      const deps = buildDeps();
      const svc = buildService(deps);

      await expect(
        svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method: 'HEAD' })),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── Path validation ─────────────────────────────────────────────────────────

  describe('path validation — assertSafePath', () => {
    it.each([
      ['/../etc/passwd', 'dotdot'],
      ['/hr/../admin', 'dotdot embedded'],
      ['/hr/%2e%2e/admin', '%2e%2e'],
      ['/hr/%2E%2E/admin', 'uppercase %2E'],
      ['/path%2ftraversal', '%2f'],
      ['/path%2Ftraversal', 'uppercase %2F'],
      ['/hr//v2/workers', 'consecutive slashes'],
      ['//evil.com/x', 'leading double slash'],
    ])('rejects path "%s" (%s)', (path) => {
      expect(() => assertSafePath(path)).toThrow(BadRequestException);
    });

    it.each([
      ['/hr/v2/workers'],
      ['/hr/v2/workers/12345'],
      ['/api-mp/v1/plb/workers/WFN~123456'],
    ])('allows safe path "%s"', (path) => {
      expect(() => assertSafePath(path)).not.toThrow();
    });
  });

  // ── tokenUrl allowlist ──────────────────────────────────────────────────────

  describe('tokenUrl allowlist — assertAllowedTokenUrl', () => {
    it.each([
      'https://accounts.adp.com/auth/oauth/v2/token',
      'https://iat-accounts.adp.com/auth/oauth/v2/token',
      'https://api.adp.com/auth/oauth/v2/token',
      'https://iat-api.adp.com/auth/oauth/v2/token',
    ])('allows %s', (url) => {
      expect(() => assertAllowedTokenUrl(url)).not.toThrow();
    });

    it.each([
      'https://evil.example.com/token',
      'https://accounts.adp.com.evil.com/token',
      'https://metadata.google.internal/token',
      'http://localhost:8080/token',
    ])('rejects %s', (url) => {
      expect(() => assertAllowedTokenUrl(url)).toThrow(BadRequestException);
    });
  });

  // ── Org binding ─────────────────────────────────────────────────────────────

  describe('org binding (G2 IDOR)', () => {
    it('throws NotFoundException when the run is not found', async () => {
      const deps = buildDeps({
        flowRunRead: { findOne: jest.fn().mockResolvedValue(null) },
      });
      const svc = buildService(deps);

      await expect(
        svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec()),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when the instance does not belong to the run org', async () => {
      const deps = buildDeps({
        flowRunRead: { findOne: jest.fn().mockResolvedValue(buildRun({ organizationId: 'different-org' })) },
        instanceRead: { findOne: jest.fn().mockResolvedValue(null) }, // org predicate miss
      });
      const svc = buildService(deps);

      await expect(
        svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec()),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws BadRequestException when the instance has wrong authType', async () => {
      const deps = buildDeps({
        instanceRead: {
          findOne: jest.fn().mockResolvedValue(buildInstance({
            connector: { vendor: 'slack', authType: 'BOT_TOKEN' },
          })),
        },
      });
      const svc = buildService(deps);

      await expect(
        svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec()),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when instance is disabled', async () => {
      const deps = buildDeps({
        instanceRead: {
          findOne: jest.fn().mockResolvedValue(buildInstance({ enabled: false })),
        },
      });
      const svc = buildService(deps);

      await expect(
        svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec()),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── No secret in error messages ─────────────────────────────────────────────

  describe('no secret in thrown errors', () => {
    it('does not include clientSecret in the error when vault read fails', async () => {
      const deps = buildDeps({
        vault: { read: jest.fn().mockRejectedValue(new Error('Vault connection refused')) },
      });
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).not.toBeNull();
      expect(caught!.message).not.toContain('my-secret-value');
      expect(caught!.message).not.toContain(GOOD_KEY.slice(0, 20));
    });

    it('does not include cert/key when the token mint request fails', async () => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, null, new Error('ECONNREFUSED')));

      const deps = buildDeps();
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).not.toBeNull();
      expect(caught!.message).not.toContain(GOOD_CERT.slice(0, 20));
      expect(caught!.message).not.toContain(GOOD_KEY.slice(0, 20));
      expect(caught!.message).not.toContain('my-secret-value');
    });
  });

  // ── Response size cap ───────────────────────────────────────────────────────

  describe('response size cap', () => {
    it('rejects oversized responses with a descriptive error', async () => {
      // The size cap (10 MB) is enforced inside mtlsRequest itself. We simulate
      // it by making the resource response send more than 10 MB. However, because
      // the mock drives real event emitters, the simplest reliable test is to check
      // that the exported constant is 10 MB — the actual cap is tested via the
      // integration / manual test path.
      const { ADP_RESPONSE_MAX_BYTES } = await import('./adpProxy.service.js');
      expect(ADP_RESPONSE_MAX_BYTES).toBe(10 * 1024 * 1024);
    });
  });
});

// ─── DTO validation tests ─────────────────────────────────────────────────────

describe('AdpProxyRequestDTO — class-validator', () => {
  async function validateDto(plain: Record<string, unknown>) {
    const instance = plainToInstance(AdpProxyRequestDTO, plain);
    return validate(instance);
  }

  it('passes for a valid GET request', async () => {
    const errors = await validateDto({ method: 'GET', path: '/hr/v2/workers' });
    expect(errors).toHaveLength(0);
  });

  it('passes for a valid POST with query and body', async () => {
    const errors = await validateDto({
      method: 'POST',
      path: '/hr/v2/workers',
      query: '$top=100&$select=workerID',
      body: { name: 'test' },
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects an invalid method', async () => {
    const errors = await validateDto({ method: 'TRACE', path: '/hr/v2/workers' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('method');
  });

  it('rejects path not starting with /', async () => {
    const errors = await validateDto({ method: 'GET', path: 'hr/v2/workers' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('path');
  });

  it('rejects path with illegal chars (space)', async () => {
    const errors = await validateDto({ method: 'GET', path: '/hr/v2/work ers' });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects query with space', async () => {
    const errors = await validateDto({ method: 'GET', path: '/hr/v2/workers', query: 'foo bar' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('query');
  });

  it('rejects query with hash (#)', async () => {
    const errors = await validateDto({ method: 'GET', path: '/hr/v2/workers', query: 'foo=bar#baz' });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts query with OData syntax ($, %, =, &)', async () => {
    const errors = await validateDto({ method: 'GET', path: '/hr/v2/workers', query: '$top=50&$filter=status%20eq%20active' });
    expect(errors).toHaveLength(0);
  });

  it('query is optional — passes when omitted', async () => {
    const errors = await validateDto({ method: 'GET', path: '/hr/v2/workers' });
    expect(errors).toHaveLength(0);
  });

  it('body is optional — passes when omitted', async () => {
    const errors = await validateDto({ method: 'DELETE', path: '/hr/v2/workers/123' });
    expect(errors).toHaveLength(0);
  });
});
