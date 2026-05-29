import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { CredentialTestController } from './credentialTest.controller.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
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

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = await Test.createTestingModule({
      controllers: [CredentialTestController],
      providers: [{ provide: ConnectorRegistryService, useValue: registry }],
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
