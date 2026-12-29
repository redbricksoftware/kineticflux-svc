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
 *  - Host/path/query rejection (path traversal, query illegal chars, unknown region)
 *  - Org binding (run from another org → NotFoundException)
 *  - Method allowlist
 *  - Response-size cap (via mocked response that exceeds 10 MB)
 *  - No secret in thrown errors
 *  - DTO validation: @Matches on path and query
 */
import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { SecretMadeForENUM } from '@kineticflux/shared-dto';
import { mayBeReadBy } from '../../secretRefs/secretRefNames.js';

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
  region: 'na',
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
    status: 'RUNNING',
    ...overrides,
  };
}

// ─── node:https mock ──────────────────────────────────────────────────────────
//
// We spread the real `node:https` module and replace only the `request`
// function. This avoids breaking other modules (e.g. stripe's NodeHttpClient)
// that also import `https` and use `https.Agent`.

type RequestCb = (res: { statusCode: number; on: (event: string, cb: (...args: unknown[]) => void) => void }) => void;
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
      write: (_data: Buffer) => {
        /* no-op */
      },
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
      destroy: (err?: Error) => {
        // Match real Node.js http.ClientRequest#destroy(err): destroying with
        // an Error emits 'error' on the request (asynchronously) — needed for
        // the response-size-cap test below, which relies on mtlsRequest's
        // req.on('error', ...) handler to reject the promise after it calls
        // req.destroy(new Error(...)) from inside the 'data' handler.
        if (err) {
          setTimeout(() => {
            for (const h of errCbs) h(err);
          }, 0).unref();
        }
      },
    };

    return reqObj;
  };
}

/**
 * Build a factory that simulates an HTTPS response streamed as multiple
 * chunks — used to drive mtlsRequest's response-size-cap enforcement, which
 * only trips once accumulated bytes across potentially many 'data' events
 * exceed ADP_RESPONSE_MAX_BYTES. Unlike makeHttpsMockImpl (single Buffer),
 * this emits `chunks` sequentially and stops (deliberately never emits 'end')
 * once destroy() has been called with an error — mirroring how a real
 * aborted response stream never reaches its natural end.
 */
function makeChunkedHttpsMockImpl(statusCode: number, chunks: Buffer[]) {
  return (_opts: unknown, cb: RequestCb): ReqObj => {
    const responseCbs: Record<string, ((...args: unknown[]) => void)[]> = {};
    const errCbs: ((...args: unknown[]) => void)[] = [];
    let destroyed = false;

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
      write: (_data: Buffer) => {
        /* no-op */
      },
      end: () => {
        setTimeout(() => {
          cb(res);
          setTimeout(() => {
            for (const chunk of chunks) {
              if (destroyed) break;
              for (const h of responseCbs['data'] ?? []) h(chunk);
            }
            // Only emit 'end' if we streamed every chunk without being
            // destroyed mid-stream (i.e. the cap was never tripped).
            if (!destroyed) {
              for (const h of responseCbs['end'] ?? []) h();
            }
          }, 0).unref();
        }, 0).unref();
      },
      destroy: (err?: Error) => {
        destroyed = true;
        if (err) {
          setTimeout(() => {
            for (const h of errCbs) h(err);
          }, 0).unref();
        }
      },
    };

    return reqObj;
  };
}

/**
 * A request whose socket never connects: `end()` produces nothing at all. Models a
 * blackholed host — the case the connect bound exists for, and the one a
 * whole-request timeout alone answers 6x too slowly.
 */
function makeHangingHttpsMockImpl() {
  return (_opts: unknown, _cb: RequestCb): ReqObj => {
    const errCbs: ((...args: unknown[]) => void)[] = [];
    return {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'error') errCbs.push(handler);
      },
      write: (_data: Buffer) => {
        /* no-op */
      },
      end: () => {
        /* never responds — the socket never comes up */
      },
      destroy: (err?: Error) => {
        if (err) {
          setTimeout(() => {
            for (const h of errCbs) h(err);
          }, 0).unref();
        }
      },
    };
  };
}

// ─── Shared mock schema for ConnectorRegistry ─────────────────────────────────

const MOCK_ADP_SCHEMA = {
  fields: [
    { key: 'clientId', type: 'text' },
    { key: 'clientSecret', type: 'password' },
    { key: 'certificatePem', type: 'pem' },
    { key: 'privateKeyPem', type: 'pem' },
    { key: 'privateKeyPassphrase', type: 'password' },
    { key: 'region', type: 'select' },
  ],
};

// ─── Build service with mocked deps ──────────────────────────────────────────

// Both FlowRun repos carry `manager.connection`: findWithReplicaFallback skips
// the fallback query when the two share a connection, so distinct sentinels are
// what keep the fallback reachable in tests.
type FlowRunRepoMock = { findOne: jest.Mock; manager: { connection: object } };

type ServiceDeps = {
  flowRunRead: FlowRunRepoMock;
  // RES-SVC-12r: the primary is consulted only when the replica MISSES, so the
  // default mock returns the run from the replica and this one is never reached
  // — a test that wants to exercise the fallback makes flowRunRead miss.
  flowRunPrimary: FlowRunRepoMock;
  instanceRead: { findOne: jest.Mock };
  secretRefRead: { findOne: jest.Mock };
  vault: { read: jest.Mock };
  secretRefService: { resolve: jest.Mock };
  connectorRegistry: { getSchema: jest.Mock };
};

// Distinct sentinels: findWithReplicaFallback skips the second query when both
// repositories share a connection (single-DB deployments), so the mocks must
// look like two different servers for the fallback to be exercised at all.
const REPLICA_CONNECTION = { name: 'read' };
const PRIMARY_CONNECTION = { name: 'default' };

function buildDeps(overrides: Partial<ServiceDeps> = {}): ServiceDeps {
  return {
    flowRunRead: { findOne: jest.fn().mockResolvedValue(buildRun()), manager: { connection: REPLICA_CONNECTION } },
    flowRunPrimary: { findOne: jest.fn().mockResolvedValue(buildRun()), manager: { connection: PRIMARY_CONNECTION } },
    instanceRead: { findOne: jest.fn().mockResolvedValue(buildInstance()) },
    secretRefRead: { findOne: jest.fn().mockResolvedValue(buildSecretRef()) },
    vault: { read: jest.fn().mockResolvedValue(ADP_VAULT_PAYLOAD) },
    // Phase-aware cred resolution (XC-secrets-F1 fix). vault.read is kept as
    // a no-op because AdpProxyService no longer calls it for credentials.
    secretRefService: { resolve: jest.fn().mockResolvedValue(ADP_VAULT_PAYLOAD) },
    connectorRegistry: { getSchema: jest.fn().mockReturnValue(MOCK_ADP_SCHEMA) },
    ...overrides,
  };
}

// ─── Dynamic import (after mock registration) ─────────────────────────────────

// Register the https mock BEFORE importing the SUT so the module-level
// `import * as https from 'node:https'` picks up the mock.
// We spread the real module to preserve Agent, globalAgent, etc. so other
// modules that import https (e.g. stripe) don't break.
const requestMock: jest.Mock = jest.fn();

jestEsm.unstable_mockModule('node:https', () => {
  const real = jestEsm.requireActual<typeof import('node:https')>('node:https');
  return {
    ...real,
    default: { ...(real as unknown as Record<string, unknown>), request: requestMock },
    request: requestMock,
  };
});

// Dynamic-import SUT after mocks are registered.
const { AdpProxyService, assertSafePath, ADP_TOKEN_EXPIRY_SAFETY_MS, ADP_CHAIN_DEADLINE_MS, ADP_CONNECT_TIMEOUT_MS, ADP_TOKEN_CACHE_MAX_ENTRIES, legTimeoutMs } = await import('./adpProxy.service.js');
const { AdpProxyRequestDTO } = await import('./adpProxy.request.dto.js');

// ─── Helper: build a service instance with arbitrary deps ─────────────────────

function buildService(deps: ServiceDeps): InstanceType<typeof AdpProxyService> {
  // Construct without NestJS DI (the decorators only attach metadata; they
  // don't change the constructor behaviour). Constructor arg order must match
  // AdpProxyService constructor: flowRunRead, flowRunPrimary, instanceRead,
  // secretRefRead, vault, secretRefService, connectorRegistry.
  return new (AdpProxyService as new (...args: unknown[]) => InstanceType<typeof AdpProxyService>)(deps.flowRunRead, deps.flowRunPrimary, deps.instanceRead, deps.secretRefRead, deps.vault, deps.secretRefService, deps.connectorRegistry);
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
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));

      const deps = buildDeps();
      const svc = buildService(deps);

      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      // Cache should have one entry.
      expect(svc.tokenCache.size).toBe(1);
      expect(svc.tokenCache.get(INSTANCE_ID)?.token).toBe('tok-abc');
      // Two https.request calls: one mint + one resource.
      expect(requestMock).toHaveBeenCalledTimes(2);
    });

    it('reads the credentials as one who may have those of a connection (svc-951-01)', async () => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));
      const deps = buildDeps();
      await buildService(deps).executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      const [, , reader] = deps.secretRefService.resolve.mock.calls[0] as [string, string, string];
      expect(mayBeReadBy({ madeFor: SecretMadeForENUM.CONNECTION }, reader)).toBe(true);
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

    // svc-028-04: the id of the connection stays the same when its credentials are changed.
    it.each([
      ['another client', { metadata: { ...ADP_METADATA, clientId: 'the-right-client' } }, ADP_VAULT_PAYLOAD],
      ['another secret', {}, JSON.stringify({ clientSecret: 'new', certificatePem: GOOD_CERT, privateKeyPem: GOOD_KEY })],
      ['another certificate', {}, JSON.stringify({ clientSecret: 'my-secret-value', certificatePem: 'new', privateKeyPem: GOOD_KEY })],
    ])('does not send the token of the credentials before: %s', async (_name, instance, vaultPayload) => {
      const authorizations: unknown[] = [];
      const answers = [{ access_token: 'tok-old', expires_in: 3600 }, {}, { access_token: 'tok-new', expires_in: 3600 }, {}, {}];
      requestMock.mockImplementation((opts: { headers: Record<string, unknown> }, cb: RequestCb) => {
        authorizations.push(opts.headers['Authorization']);
        return makeHttpsMockImpl(200, JSON.stringify(answers[authorizations.length - 1]))(opts, cb);
      });
      const instanceRead = { findOne: jest.fn().mockResolvedValueOnce(buildInstance()).mockResolvedValue(buildInstance(instance)) };
      const secretRefService = { resolve: jest.fn().mockResolvedValueOnce(ADP_VAULT_PAYLOAD).mockResolvedValue(vaultPayload) };
      const svc = buildService(buildDeps({ instanceRead, secretRefService }));

      for (let i = 0; i < 3; i++) await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(authorizations).toEqual([undefined, 'Bearer tok-old', undefined, 'Bearer tok-new', 'Bearer tok-new']);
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
        .mockImplementationOnce(makeHttpsMockImpl(401, JSON.stringify({ error: 'unauthorized' }))) // resource → 401
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-second', expires_in: 3600 }))) // re-mint
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] }))); // retry → 200

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(result.statusCode).toBe(200);
      // 4 calls: mint + 401 resource + re-mint + retry resource.
      expect(requestMock).toHaveBeenCalledTimes(4);
    });

    const refusedWith400 = JSON.stringify({ error: 'invalid_request', error_description: 'Validation error' });

    it('does the same for the 400 with which ADP refuses an expired token, also for a write', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-first', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(400, refusedWith400))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-second', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ done: true })));

      expect(await buildService(buildDeps()).executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method: 'POST' }))).toEqual({ statusCode: 200, body: { done: true } });
      expect(requestMock).toHaveBeenCalledTimes(4);
    });

    it('gives the answer of ADP as it is when a new token does not help', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-first', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(400, refusedWith400))
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-second', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(400, refusedWith400));

      expect((await buildService(buildDeps()).executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).statusCode).toBe(400);
      expect(requestMock).toHaveBeenCalledTimes(4);
    });

    it.each([[{ confirmMessage: { processMessages: [] } }], ['Bad Request'], [null]])('gives any other 400 to the runner as it is: %j', async (body) => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(400, JSON.stringify(body)));

      expect(await buildService(buildDeps()).executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method: 'POST' }))).toEqual({ statusCode: 400, body });
      expect(requestMock).toHaveBeenCalledTimes(2);
    });

    it('if re-mint also fails, returns the original 401 response', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(401, JSON.stringify({ error: 'unauthorized' }))) // resource → 401
        .mockImplementationOnce(makeHttpsMockImpl(400, JSON.stringify({ error: 'invalid_client' }))); // re-mint fails

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      // Returns the original 401 body.
      expect(result.statusCode).toBe(401);
    });

    it('says that ADP is not available when the re-mint fails for that reason, and not that the credentials are wrong (svc-028-05)', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-first', expires_in: 3600 })))
        .mockImplementationOnce(makeHttpsMockImpl(401, JSON.stringify({ error: 'unauthorized' })))
        .mockImplementationOnce(makeHttpsMockImpl(503, JSON.stringify({ error: 'unavailable' })));
      const reached: boolean[] = [];

      await expect(buildService(buildDeps()).executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method: 'POST' }), (r) => reached.push(r))).rejects.toBeInstanceOf(ServiceUnavailableException);
      // ADP refused the request with the 401, so the runner may send it again.
      expect(reached.at(-1)).toBe(false);
    });
  });

  // ── Method allowlist ────────────────────────────────────────────────────────

  describe('method allowlist', () => {
    it.each(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])('allows method %s', async (method) => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({})));

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method, path: '/hr/v2/workers' }));
      expect(result.statusCode).toBe(200);
    });

    it('rejects method HEAD at the service level', async () => {
      const deps = buildDeps();
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec({ method: 'HEAD' }))).rejects.toMatchObject({ status: 400, refusal: 'request' });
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
      expect(() => assertSafePath(path)).toThrow(expect.objectContaining({ status: 400, refusal: 'request' }) as Error);
    });

    it.each([['/hr/v2/workers'], ['/hr/v2/workers/12345'], ['/api-mp/v1/plb/workers/WFN~123456']])('allows safe path "%s"', (path) => {
      expect(() => assertSafePath(path)).not.toThrow();
    });
  });

  // ── Region ──────────────────────────────────────────────────────────────────

  describe('region', () => {
    const runWith = async (metadata: Record<string, unknown>, vault: Record<string, unknown> = {}) => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));
      const deps = buildDeps({
        instanceRead: { findOne: jest.fn().mockResolvedValue(buildInstance({ metadata: { clientId: 'my-client-id', ...metadata } })) },
        secretRefService: { resolve: jest.fn().mockResolvedValue(JSON.stringify({ ...(JSON.parse(ADP_VAULT_PAYLOAD) as object), ...vault })) },
      });
      await buildService(deps).executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      return requestMock.mock.calls.map(([options]) => options as { hostname: string; passphrase?: string });
    };

    it.each([
      ['na', ['accounts.adp.com', 'api.adp.com']],
      ['eu', ['accounts.eu.adp.com', 'api.eu.adp.com']],
      // From before there was a choice.
      [undefined, ['accounts.adp.com', 'api.adp.com']],
    ])('%s gets both the token and the data from its own hosts', async (region, hosts) => {
      expect((await runWith({ region })).map(({ hostname }) => hostname)).toEqual(hosts);
    });

    it.each(['mars', 'evil.example.com', 'toString'])('refuses %s before any request', async (region) => {
      await expect(runWith({ region })).rejects.toMatchObject({ status: 400, refusal: 'credentials' });
      expect(requestMock).not.toHaveBeenCalled();
    });

    it('opens an encrypted key with its passphrase at both calls', async () => {
      expect((await runWith({}, { privateKeyPassphrase: 'p' })).map(({ passphrase }) => passphrase)).toEqual(['p', 'p']);
    });
  });

  // ── Org binding ─────────────────────────────────────────────────────────────

  describe('org binding (G2 IDOR)', () => {
    it('throws NotFoundException when the run is genuinely absent from BOTH replica and primary', async () => {
      const deps = buildDeps({
        flowRunRead: { findOne: jest.fn().mockResolvedValue(null), manager: { connection: REPLICA_CONNECTION } },
        flowRunPrimary: { findOne: jest.fn().mockResolvedValue(null), manager: { connection: PRIMARY_CONNECTION } },
      });
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(NotFoundException);
      // Both were asked: a 404 here is permanent to the runner, so it must not
      // rest on the replica's answer alone.
      expect(deps.flowRunRead.findOne).toHaveBeenCalledTimes(1);
      expect(deps.flowRunPrimary.findOne).toHaveBeenCalledTimes(1);
    });

    it('RES-SVC-12r: a replica miss falls back to the primary instead of 404ing a live run', async () => {
      // The runner writes the FlowRun and calls here immediately; under replica
      // lag the row is not visible yet. A 404 reads as PERMANENT to the runner,
      // so it abandons the request for a run that plainly exists.
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));
      const deps = buildDeps({
        flowRunRead: { findOne: jest.fn().mockResolvedValue(null), manager: { connection: REPLICA_CONNECTION } },
      });
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(result.statusCode).toBe(200);
      expect(deps.flowRunPrimary.findOne).toHaveBeenCalledTimes(1);
    });

    // svc-028-06: the rows are there, and only the organization in the query keeps them apart.
    it.each([
      ['the connection', { organizationId: 'other-org' }, { organizationId: 'other-org' }],
      ['the secret', {}, { organizationId: 'other-org' }],
    ])('throws NotFoundException when %s belongs to another organization than the run', async (_name, instance, secretRef) => {
      const tableOf = (row: Record<string, unknown>) => ({
        findOne: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(Object.entries(where).every(([key, value]) => row[key] === value) ? row : null)),
      });
      const secretRefService = { resolve: jest.fn() };
      const svc = buildService(buildDeps({ instanceRead: tableOf(buildInstance(instance)), secretRefRead: tableOf(buildSecretRef(secretRef)), secretRefService }));

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(NotFoundException);
      expect(secretRefService.resolve).not.toHaveBeenCalled();
      expect(requestMock).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the instance has wrong authType', async () => {
      const deps = buildDeps({
        instanceRead: {
          findOne: jest.fn().mockResolvedValue(
            buildInstance({
              connector: { vendor: 'slack', authType: 'BOT_TOKEN' },
            }),
          ),
        },
      });
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws BadRequestException when instance is disabled', async () => {
      const deps = buildDeps({
        instanceRead: {
          findOne: jest.fn().mockResolvedValue(buildInstance({ enabled: false })),
        },
      });
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toMatchObject({ status: 400, refusal: 'disabled' });
    });
  });

  // ── No secret in error messages ─────────────────────────────────────────────

  describe('no secret in thrown errors', () => {
    it('does not include clientSecret in the error when secret resolution fails', async () => {
      const deps = buildDeps({
        secretRefService: { resolve: jest.fn().mockRejectedValue(new Error('Vault connection refused')) },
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
    it('exports the documented 10 MB constant', async () => {
      const { ADP_RESPONSE_MAX_BYTES } = await import('./adpProxy.service.js');
      expect(ADP_RESPONSE_MAX_BYTES).toBe(10 * 1024 * 1024);
    });

    // SVC-TEST-004: exercises the ACTUAL byte-accumulation + req.destroy()
    // enforcement inside mtlsRequest (adpProxy.service.ts:175-180), not just
    // the exported constant — closing the gap where a regression in that
    // logic (e.g. the byte counter or destroy() call removed) would keep
    // every other test green while the DoS protection silently disappeared.
    it('aborts the request once accumulated response bytes exceed the cap', async () => {
      const { ADP_RESPONSE_MAX_BYTES } = await import('./adpProxy.service.js');

      const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB
      // Three 4 MB chunks = 12 MB total, crossing the 10 MB cap partway
      // through the third chunk — mirrors a real large/hostile response
      // streamed over multiple TCP reads rather than one giant buffer.
      const chunks = [Buffer.alloc(CHUNK_SIZE, 'a'), Buffer.alloc(CHUNK_SIZE, 'b'), Buffer.alloc(CHUNK_SIZE, 'c')];
      expect(chunks.reduce((sum, c) => sum + c.length, 0)).toBeGreaterThan(ADP_RESPONSE_MAX_BYTES);

      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 }))).mockImplementationOnce(makeChunkedHttpsMockImpl(200, chunks));

      const deps = buildDeps();
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).not.toBeNull();
      expect(caught!.message).toContain(`${ADP_RESPONSE_MAX_BYTES}`);
      expect(caught!.message).toMatch(/byte limit/i);
    });

    it('does NOT abort a response that stays within the cap', async () => {
      const smallBody = JSON.stringify({ workers: [{ id: '1' }] });
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 }))).mockImplementationOnce(makeChunkedHttpsMockImpl(200, [Buffer.from(smallBody)]));

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(result.statusCode).toBe(200);
      expect(result.body).toEqual({ workers: [{ id: '1' }] });
    });
  });

  // ── Mint / resource error classification (adpproxyserv-1-1) ──────────────────
  //
  // Transient failures (transport errors + 5xx from the IdP / ADP) must surface
  // as 503 (retryable) via the SHARED throwClassifiedMintError/isTransientMintError
  // helper — a momentary IdP blip must not permanently fail a run as a 400.
  // Genuine 4xx / credential errors stay 400. Mirrors every other JIT-mint vendor.

  describe('mint/resource error classification (1-1)', () => {
    it('surfaces a mint transport error (ECONNREFUSED) as 503 ServiceUnavailableException', async () => {
      // Mint call errors at the transport layer.
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, null, new Error('connect ECONNREFUSED 10.0.0.1:443')));

      const deps = buildDeps();
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('surfaces a mint 5xx (IdP outage) as 503 ServiceUnavailableException', async () => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(503, JSON.stringify({ error: 'server_error' })));

      const deps = buildDeps();
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('keeps a genuine mint 4xx (invalid_client) as 400 and never leaks error_description', async () => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(400, JSON.stringify({ error: 'invalid_client', error_description: 'client id 999 secret rejected' })));

      const deps = buildDeps();
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      expect(caught).toMatchObject({ refusal: 'credentials' }); // runner-031-02
      // The IdP's error_description is logged to ops only — never echoed to the runner.
      expect(caught!.message).not.toContain('client id 999');
    });

    // ── RW-SVC: whole-chain deadline, connect bound, bounded token cache ──────
    //
    // Each leg was once bounded at 30s and nothing bounded the sum, so mint +
    // resource + re-mint + retry could hold the runner's connection ~120s on a
    // route it treats as one call. And nothing separated "the host never
    // answered the handshake" from "the host is thinking", so a blackholed ADP
    // cost a full leg budget to discover.

    it('svc is done before the runner gives up on the call, after 30 s (svc-028-02)', () => {
      expect(ADP_CHAIN_DEADLINE_MS).toBeLessThanOrEqual(25_000);
    });

    it('legTimeoutMs gives the leg whatever is left of the chain deadline', () => {
      expect(legTimeoutMs(1_000_000 + 7_000, 1_000_000)).toBe(7_000);
    });

    it('legTimeoutMs refuses a leg once the deadline is spent', () => {
      expect(() => legTimeoutMs(1_000_000, 1_000_000)).toThrow(/overall deadline/);
      expect(() => legTimeoutMs(999_000, 1_000_000)).toThrow(/overall deadline/);
    });

    it('refuses the resource leg WITHOUT a network call once the chain deadline is spent', async () => {
      let nowMs = 1_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
      try {
        // The mint leg answers, but burns more than the whole chain budget doing
        // it. The resource leg must then be refused outright rather than given a
        // fresh 30s of its own — that stacking is the ~120s worst case.
        requestMock.mockImplementationOnce((opts: unknown, cb: RequestCb) => {
          nowMs += ADP_CHAIN_DEADLINE_MS + 1_000;
          return makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-abc', expires_in: 3600 }))(opts, cb);
        });

        const svc = buildService(buildDeps());

        await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(requestMock).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    // When it ends is checked against real sockets in adpProxy.timeouts.spec.ts.
    it('maps a connect-phase timeout to 503 instead of burning the whole leg budget', async () => {
      requestMock.mockImplementationOnce(makeHangingHttpsMockImpl());
      jest.useFakeTimers();
      try {
        const refused = expect(buildService(buildDeps()).executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toThrow(/connect timed out/);
        await jest.advanceTimersByTimeAsync(ADP_CONNECT_TIMEOUT_MS);
        await refused;
      } finally {
        jest.useRealTimers();
      }
      expect(ADP_CONNECT_TIMEOUT_MS).toBeLessThan(ADP_CHAIN_DEADLINE_MS);
    });

    it('bounds the token cache: at the cap, the oldest live entry is evicted', async () => {
      const svc = buildService(buildDeps());
      // Fill to the cap with entries nowhere near expiry, so the expired-first
      // sweep cannot make room and the FIFO evictor has to.
      const farFuture = Date.now() + 24 * 60 * 60 * 1000;
      for (let i = 0; i < ADP_TOKEN_CACHE_MAX_ENTRIES; i++) svc.tokenCache.set(`inst-${i}`, { token: `t${i}`, expiresAt: farFuture, credentialsId: 'x' });

      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-new', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));
      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(svc.tokenCache.size).toBe(ADP_TOKEN_CACHE_MAX_ENTRIES);
      expect(svc.tokenCache.has('inst-0')).toBe(false);
      expect(svc.tokenCache.has(`inst-${ADP_TOKEN_CACHE_MAX_ENTRIES - 1}`)).toBe(true);
      expect(svc.tokenCache.get(INSTANCE_ID)?.token).toBe('tok-new');
    });

    it('sweeps entries past the expiry safety margin before evicting live ones', async () => {
      const svc = buildService(buildDeps());
      const farFuture = Date.now() + 24 * 60 * 60 * 1000;
      // One entry inside the safety margin (unusable) plus one healthy entry.
      svc.tokenCache.set('stale', { token: 'stale-tok', expiresAt: Date.now() + 1_000, credentialsId: 'x' });
      svc.tokenCache.set('healthy', { token: 'healthy-tok', expiresAt: farFuture, credentialsId: 'x' });

      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok-new', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ workers: [] })));
      await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());

      expect(svc.tokenCache.has('stale')).toBe(false);
      expect(svc.tokenCache.has('healthy')).toBe(true);
    });

    it('surfaces a resource-call transport error (ECONNRESET) as 503 ServiceUnavailableException', async () => {
      requestMock
        .mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 }))) // mint OK
        .mockImplementationOnce(makeHttpsMockImpl(200, null, new Error('read ECONNRESET'))); // resource errors

      const deps = buildDeps();
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  // ── Vendor assertion (adpproxyserv-1-2) ─────────────────────────────────────
  //
  // authType alone does NOT identify a vendor. MTLS_OAUTH2 is ADP-exclusive today,
  // but a future second MTLS_OAUTH2 vendor's cert must never be POSTed to api.adp.com
  // under the 'adp' schema. Assert connector.vendor === 'adp' BEFORE getSchema/cert.

  describe('vendor assertion (1-2)', () => {
    it('rejects an MTLS_OAUTH2 instance whose connector.vendor is NOT adp, before schema/cert', async () => {
      const deps = buildDeps({
        instanceRead: {
          findOne: jest.fn().mockResolvedValue(
            buildInstance({
              // Hypothetical future MTLS_OAUTH2 vendor — passes the authType gate.
              connector: { vendor: 'workday', authType: 'MTLS_OAUTH2' },
            }),
          ),
        },
      });
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(BadRequestException);

      // Fail-closed: never reached the ADP schema lookup or sent the cert over mTLS.
      expect(deps.connectorRegistry.getSchema).not.toHaveBeenCalled();
      expect(requestMock).not.toHaveBeenCalled();
    });

    it('still allows the real adp instance (vendor=adp) through to mint', async () => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ access_token: 'tok', expires_in: 3600 }))).mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({})));

      const deps = buildDeps();
      const svc = buildService(deps);

      const result = await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      expect(result.statusCode).toBe(200);
      expect(deps.connectorRegistry.getSchema).toHaveBeenCalledWith('adp');
    });
  });

  // ── loadAdpCreds error branches + first-mint failures (adpproxyserv-1-4) ─────
  //
  // Security-adjacent branches: every failure must produce a CLEAN, secret-free
  // error (no ciphertext, no other credential material) — not an empty-cred
  // success or a leak.

  describe('loadAdpCreds error branches (1-4)', () => {
    it('rejects when the instance has no secretRefId', async () => {
      const deps = buildDeps({
        instanceRead: { findOne: jest.fn().mockResolvedValue(buildInstance({ secretRefId: null })) },
      });
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(BadRequestException);
      expect(requestMock).not.toHaveBeenCalled();
    });

    it('rejects with NotFoundException when the SecretRef row is not found', async () => {
      const deps = buildDeps({
        secretRefRead: { findOne: jest.fn().mockResolvedValue(null) },
      });
      const svc = buildService(deps);

      await expect(svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects a non-JSON Vault payload without leaking the payload bytes', async () => {
      const CIPHERTEXT_LIKE = 'vault:v2:AAAA-not-json-ciphertext-BBBB';
      const deps = buildDeps({
        secretRefService: { resolve: jest.fn().mockResolvedValue(CIPHERTEXT_LIKE) },
      });
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      expect(caught!.message).toMatch(/not valid JSON/i);
      // The raw (possibly ciphertext) payload must never appear in the error.
      expect(caught!.message).not.toContain(CIPHERTEXT_LIKE);
    });

    it('rejects a payload missing a required credential field (clientSecret) without leaking other creds', async () => {
      // Vault payload provides cert + key but NOT clientSecret.
      const deps = buildDeps({
        secretRefService: { resolve: jest.fn().mockResolvedValue(JSON.stringify({ certificatePem: GOOD_CERT, privateKeyPem: GOOD_KEY })) },
      });
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      expect(caught!.message).toContain('clientSecret');
      // Naming the missing field must not drag the private key into the message.
      expect(caught!.message).not.toContain(GOOD_KEY.slice(0, 20));
      expect(requestMock).not.toHaveBeenCalled();
    });

    it('rejects a first-mint 200 response that omits access_token', async () => {
      requestMock.mockImplementationOnce(makeHttpsMockImpl(200, JSON.stringify({ token_type: 'Bearer' })));

      const deps = buildDeps();
      const svc = buildService(deps);

      let caught: Error | null = null;
      try {
        await svc.executeForRun(INSTANCE_ID, RUN_ID, makeSpec());
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      expect(caught!.message).toMatch(/access_token/i);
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
