import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { CredentialTestController } from './credentialTest.controller.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { ConnectorInstanceService } from '../services/connectorInstance.service.js';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PerUserVendorThrottlerGuard } from '../guards/perUserVendor.throttler.guard.js';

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
  // The controller now runs the schema-driven SSRF guard (via the instance
  // service) BEFORE forwarding to the registry adapter. Default = pass; the
  // SSRF-specific test below makes it reject.
  const instanceService = {
    enforceCredentialFieldsSsrfGuard: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    instanceService.enforceCredentialFieldsSsrfGuard.mockResolvedValue(undefined);
    const m = await Test.createTestingModule({
      controllers: [CredentialTestController],
      providers: [
        { provide: ConnectorRegistryService, useValue: registry },
        { provide: ConnectorInstanceService, useValue: instanceService },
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
    expect(instanceService.enforceCredentialFieldsSsrfGuard).toHaveBeenCalledWith('elasticsearch', { baseUrl: 'https://es.public.example', apiKey: 'k' });
    // Guard ran first, then the adapter dispatch.
    const guardOrder = instanceService.enforceCredentialFieldsSsrfGuard.mock.invocationCallOrder[0];
    const runOrder = registry.validateAndRun.mock.invocationCallOrder[0];
    expect(guardOrder).toBeLessThan(runOrder);
  });

  it('rejects (and NEVER calls the adapter) when the SSRF guard throws (private-IP host)', async () => {
    instanceService.enforceCredentialFieldsSsrfGuard.mockRejectedValueOnce(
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
