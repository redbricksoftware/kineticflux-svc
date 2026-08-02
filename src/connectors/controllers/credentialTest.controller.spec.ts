import { Test } from '@nestjs/testing';
import { BadRequestException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerException } from '@nestjs/throttler';
import type { ThrottlerModuleOptions, ThrottlerStorage } from '@nestjs/throttler';
import { CredentialTestController } from './credentialTest.controller.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { CRED_TEST_DEFAULT_LIMIT, PerUserVendorThrottlerGuard } from '../guards/perUserVendor.throttler.guard.js';

describe('CredentialTestController', () => {
  let ctl: CredentialTestController;
  // After Fix 2, the controller calls a single `validateAndRun` on the
  // registry. The internal sequencing (shape gate → adapter) is the
  // registry's responsibility and is unit-tested in
  // connectorRegistry.service.spec.ts — the controller spec only asserts
  // that the controller forwards (vendor, fields) and propagates the
  // result/exception.
  const registry = {
    validateAndRun: jest.fn(),
    getSchema: jest.fn(),
  };
  // The controller now runs the schema-driven SSRF guard (via the guard
  // service) BEFORE forwarding to the registry adapter. Default = pass; the
  // SSRF-specific test below makes it reject.
  const ssrfGuard = {
    enforceCredentialFieldsSsrfGuard: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    ssrfGuard.enforceCredentialFieldsSsrfGuard.mockResolvedValue(undefined);
    const m = await Test.createTestingModule({
      controllers: [CredentialTestController],
      providers: [
        { provide: ConnectorRegistryService, useValue: registry },
        { provide: CredentialSsrfGuardService, useValue: ssrfGuard },
      ],
    })
      // The controller is decorated with three guards; for direct-call unit
      // tests we short-circuit each. Throttler/guards have their own dedicated
      // unit specs (see perUserVendor.throttler.guard.spec.ts).
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PerUserVendorThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctl = m.get(CredentialTestController);
  });

  it('forwards (vendor, fields) to the registry and returns the result', async () => {
    registry.validateAndRun.mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 11 });
    const result = await ctl.test('org-1', 'adp', { fields: { clientId: 'x' } });
    expect(registry.validateAndRun).toHaveBeenCalledWith('adp', { clientId: 'x' });
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    expect(result.durationMs).toBe(11);
  });

  it('returns FAILED + reason when the registry reports failure', async () => {
    registry.validateAndRun.mockResolvedValue({ status: CredentialTestStatusENUM.FAILED, durationMs: 5, reason: 'invalid_client' });
    const result = await ctl.test('org-1', 'adp', { fields: {} });
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('invalid_client');
  });

  it('runs the schema-driven SSRF guard BEFORE the registry adapter', async () => {
    registry.validateAndRun.mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 7 });
    await ctl.test('org-1', 'elasticsearch', { fields: { baseUrl: 'https://es.public.example', apiKey: 'k' } });
    expect(ssrfGuard.enforceCredentialFieldsSsrfGuard).toHaveBeenCalledWith('elasticsearch', { baseUrl: 'https://es.public.example', apiKey: 'k' });
    // Guard ran first, then the adapter dispatch.
    const guardOrder = ssrfGuard.enforceCredentialFieldsSsrfGuard.mock.invocationCallOrder[0];
    const runOrder = registry.validateAndRun.mock.invocationCallOrder[0];
    expect(guardOrder).toBeLessThan(runOrder);
  });

  it('rejects (and NEVER calls the adapter) when the SSRF guard throws (private-IP host)', async () => {
    ssrfGuard.enforceCredentialFieldsSsrfGuard.mockRejectedValueOnce(
      new BadRequestException({
        message: 'Invalid Elasticsearch credentials',
        errors: [{ property: 'baseUrl', constraints: { ssrf: 'baseUrl must not resolve to a loopback / private / link-local / metadata address' } }],
      }),
    );
    await expect(ctl.test('org-1', 'elasticsearch', { fields: { baseUrl: 'https://169.254.169.254/', apiKey: 'k' } })).rejects.toBeInstanceOf(BadRequestException);
    // The adapter must never be reached — no blind SSRF probe.
    expect(registry.validateAndRun).not.toHaveBeenCalled();
  });

  it('propagates BadRequestException from the shape gate (registry throws inside validateAndRun)', async () => {
    registry.validateAndRun.mockRejectedValue(
      new BadRequestException({
        message: 'Invalid credential shape',
        errors: [{ property: 'clientSecret', constraints: { required: "'clientSecret' is required" } }],
      }),
    );
    await expect(ctl.test('org-1', 'adp', { fields: { clientId: 'x' } })).rejects.toBeInstanceOf(BadRequestException);
    expect(registry.validateAndRun).toHaveBeenCalledWith('adp', { clientId: 'x' });
  });
});

// ---------------------------------------------------------------------------
// SVC-BUG-320 — cross-guard throttling regression
// ---------------------------------------------------------------------------
//
// The tests above short-circuit every guard, so they cannot catch the actual
// bug (a route's @Throttle override bleeding into a DIFFERENT guard). This
// section runs the REAL `ThrottlerGuard` (the app-wide global one, stood up
// exactly like app.module.ts's `APP_GUARD` registration) and the REAL
// `PerUserVendorThrottlerGuard` against the REAL decorated `.test` handler,
// backed by an in-memory storage — proving the two guards behave
// independently: the global guard never enforces the tight cred-test budget,
// and the per-(user,vendor) guard is the one that does.

/** Local shape mirroring @nestjs/throttler's internal ThrottlerStorageRecord — not part of its public export surface. */
interface FakeThrottlerStorageRecord {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}

class FakeThrottlerStorage implements ThrottlerStorage {
  private readonly hits = new Map<string, number>();
  increment(key: string, ttl: number, limit: number, blockDuration: number): Promise<FakeThrottlerStorageRecord> {
    const totalHits = (this.hits.get(key) ?? 0) + 1;
    this.hits.set(key, totalHits);
    return Promise.resolve({ totalHits, timeToExpire: ttl, isBlocked: totalHits > limit, timeToBlockExpire: blockDuration });
  }
}

function fakeExecutionContext(handler: (...args: never[]) => unknown, klass: abstract new (...args: never[]) => unknown, req: Record<string, unknown>): ExecutionContext {
  const res = { header: jest.fn() };
  return {
    getHandler: () => handler,
    getClass: () => klass,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

describe('CredentialTestController throttling (SVC-BUG-320)', () => {
  let storage: FakeThrottlerStorage;
  let globalGuard: ThrottlerGuard;
  let credGuard: PerUserVendorThrottlerGuard;

  beforeEach(async () => {
    storage = new FakeThrottlerStorage();
    const reflector = new Reflector();
    // Mirrors app.module.ts's ThrottlerModule.forRootAsync: a single unnamed
    // ('default') entry, generous limit, shared by BOTH guard instances below
    // (same as production — one ThrottlerModuleOptions provider app-wide).
    const globalOptions = { throttlers: [{ ttl: 60_000, limit: 300 }], skipIf: () => false } as unknown as ThrottlerModuleOptions;

    globalGuard = new ThrottlerGuard(globalOptions, storage, reflector);
    await globalGuard.onModuleInit();

    credGuard = new PerUserVendorThrottlerGuard(globalOptions, storage, reflector);
    await credGuard.onModuleInit();
  });

  const testHandler = CredentialTestController.prototype.test;

  it('the global IP-keyed guard never throttles the credential-test route (SkipThrottle), no matter the call volume', async () => {
    // An unauthenticated flood behind a shared IP — the exact SVC-BUG-320
    // scenario. Pre-fix, this would have exhausted a 5-request bucket by the
    // old @Throttle({default:...}) override leaking into this guard.
    const req = { ip: '203.0.113.9', params: { vendor: 'adp' }, body: {} };
    const ctx = fakeExecutionContext(testHandler, CredentialTestController, req);

    for (let i = 0; i < 50; i++) {
      await expect(globalGuard.canActivate(ctx)).resolves.toBe(true);
    }
  });

  it('the per-(user,vendor) guard enforces its own 5/min budget on the credential-test route', async () => {
    const req = { user: { sub: 'user-A' }, params: { vendor: 'adp' }, body: {} };
    const ctx = fakeExecutionContext(testHandler, CredentialTestController, req);

    for (let i = 0; i < CRED_TEST_DEFAULT_LIMIT; i++) {
      await expect(credGuard.canActivate(ctx)).resolves.toBe(true);
    }
    await expect(credGuard.canActivate(ctx)).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('a different vendor for the same user gets an independent budget, unaffected by the other vendor being exhausted', async () => {
    const adpReq = { user: { sub: 'user-A' }, params: { vendor: 'adp' }, body: {} };
    const adpCtx = fakeExecutionContext(testHandler, CredentialTestController, adpReq);
    for (let i = 0; i < CRED_TEST_DEFAULT_LIMIT; i++) {
      await credGuard.canActivate(adpCtx);
    }
    await expect(credGuard.canActivate(adpCtx)).rejects.toBeInstanceOf(ThrottlerException);

    const stripeReq = { user: { sub: 'user-A' }, params: { vendor: 'stripe' }, body: {} };
    const stripeCtx = fakeExecutionContext(testHandler, CredentialTestController, stripeReq);
    await expect(credGuard.canActivate(stripeCtx)).resolves.toBe(true);
  });

  it('the global guard still enforces the default budget normally on an UNRELATED route with no SkipThrottle', async () => {
    // Sanity check that @SkipThrottle is scoped to the decorated handler, not
    // some accidental class-wide or guard-wide disable.
    class UnrelatedController {
      op() {
        return null;
      }
    }
    const unrelatedCtx = fakeExecutionContext(UnrelatedController.prototype.op, UnrelatedController, { ip: '203.0.113.9' });
    const incrementSpy = jest.spyOn(storage, 'increment');

    await globalGuard.canActivate(unrelatedCtx);

    expect(incrementSpy).toHaveBeenCalled();
  });
});
