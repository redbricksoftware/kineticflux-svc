import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { CredentialTestController } from './credentialTest.controller';
import { ConnectorRegistryService } from '../services/connectorRegistry.service';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { PerUserVendorThrottlerGuard } from '../guards/perUserVendor.throttler.guard';

describe('CredentialTestController', () => {
  let ctl: CredentialTestController;
  const registry = {
    run: jest.fn(),
    getSchema: jest.fn(),
    validateFieldsShape: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    // Default: shape-validation no-ops; tests that exercise the 400 path
    // override this in-place.
    registry.validateFieldsShape.mockImplementation(() => undefined);
    const m = await Test.createTestingModule({
      controllers: [CredentialTestController],
      providers: [{ provide: ConnectorRegistryService, useValue: registry }],
    })
      // The controller is decorated with three guards; for direct-call unit
      // tests we short-circuit each. Throttler/guards have their own dedicated
      // unit specs (see perUserVendor.throttler.guard.spec.ts).
      .overrideGuard(AccessTokenGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard).useValue({ canActivate: () => true })
      .overrideGuard(PerUserVendorThrottlerGuard).useValue({ canActivate: () => true })
      .compile();
    ctl = m.get(CredentialTestController);
  });

  it('forwards (vendor, fields) to the registry and returns the result', async () => {
    registry.run.mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 11 });
    const result = await ctl.test('org-1', 'adp', { fields: { clientId: 'x' } });
    expect(registry.run).toHaveBeenCalledWith('adp', { clientId: 'x' });
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    expect(result.durationMs).toBe(11);
  });

  it('returns FAILED + reason when the registry reports failure', async () => {
    registry.run.mockResolvedValue({ status: CredentialTestStatusENUM.FAILED, durationMs: 5, reason: 'invalid_client' });
    const result = await ctl.test('org-1', 'adp', { fields: {} });
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('invalid_client');
  });

  describe('shape validation', () => {
    it('runs validateFieldsShape BEFORE invoking the adapter and 400s when the shape is bad', async () => {
      registry.validateFieldsShape.mockImplementation(() => {
        throw new BadRequestException({ message: 'Invalid credential shape', errors: [{ property: 'clientSecret', constraints: { required: "'clientSecret' is required" } }] });
      });

      await expect(ctl.test('org-1', 'adp', { fields: { clientId: 'x' } })).rejects.toBeInstanceOf(BadRequestException);
      // Critical: adapter never invoked when shape validation fails.
      expect(registry.run).not.toHaveBeenCalled();
      // The validator was asked about (vendor, fields).
      expect(registry.validateFieldsShape).toHaveBeenCalledWith('adp', { clientId: 'x' });
    });

    it('invokes shape-validation BEFORE the adapter (order check) on the happy path', async () => {
      const callOrder: string[] = [];
      registry.validateFieldsShape.mockImplementation(() => {
        callOrder.push('validate');
      });
      registry.run.mockImplementation(async () => {
        callOrder.push('run');
        return { status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 };
      });

      await ctl.test('org-1', 'adp', { fields: { clientId: 'x' } });
      expect(callOrder).toEqual(['validate', 'run']);
    });
  });
});
