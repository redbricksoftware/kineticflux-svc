/**
 * Controller-level unit test for InternalResolveSecretsController.
 *
 * OrgVaultService is fully mocked. Verifies:
 *   - POST :runId/resolve-secrets body validates via ResolveSecretsDTO.
 *   - 200 response carries the service's returned secrets map.
 *   - 503 when service throws ServiceUnavailableException.
 *   - 403 when service throws ForbiddenException.
 *   - req.runner is extracted and passed to resolveSecretsForRun.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { InternalResolveSecretsController } from './internalResolveSecrets.controller.js';
import { OrgVaultService } from '../services/orgVault.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import type { Request } from 'express';

describe('InternalResolveSecretsController', () => {
  let controller: InternalResolveSecretsController;
  let orgVaultService: { resolveSecretsForRun: jest.MockedFunction<OrgVaultService['resolveSecretsForRun']> };

  beforeEach(async () => {
    orgVaultService = {
      resolveSecretsForRun: jest.fn(),
    };

    const mod: TestingModule = await Test.createTestingModule({
      controllers: [InternalResolveSecretsController],
      providers: [
        { provide: OrgVaultService, useValue: orgVaultService },
        // InternalRunnerGuard now requires Redis for nonce replay protection.
        // Unit tests stub it out — replay protection is tested in the guard's own spec.
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
      ],
    }).compile();

    controller = mod.get(InternalResolveSecretsController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Helper: build a minimal Express-like Request with optional runner metadata
  // -------------------------------------------------------------------------
  function buildReq(runner?: { boundOrganizationId?: string | null }): Request {
    return { runner } as unknown as Request;
  }

  // -------------------------------------------------------------------------
  // 1. Returns 200 with the service's secrets map
  // -------------------------------------------------------------------------
  it('returns 200 with secrets map from service', async () => {
    const secretMap = { 'ref-1': 'plaintext-1', 'ref-2': 'plaintext-2' };
    orgVaultService.resolveSecretsForRun.mockResolvedValue({ secrets: secretMap });

    const result = await controller.resolveSecrets('run-id-abc', { secretRefIds: ['ref-1', 'ref-2'] }, buildReq());

    expect(result).toEqual({ secrets: secretMap });
    expect(orgVaultService.resolveSecretsForRun).toHaveBeenCalledWith('run-id-abc', ['ref-1', 'ref-2'], {});
  });

  // -------------------------------------------------------------------------
  // 2. Empty secretRefIds → still passes through
  // -------------------------------------------------------------------------
  it('passes empty secretRefIds to service', async () => {
    orgVaultService.resolveSecretsForRun.mockResolvedValue({ secrets: {} });

    const result = await controller.resolveSecrets('run-id-empty', { secretRefIds: [] }, buildReq());

    expect(result).toEqual({ secrets: {} });
    expect(orgVaultService.resolveSecretsForRun).toHaveBeenCalledWith('run-id-empty', [], {});
  });

  // -------------------------------------------------------------------------
  // 3. Service throws ServiceUnavailableException → propagates 503
  // -------------------------------------------------------------------------
  it('propagates 503 ServiceUnavailableException from service', async () => {
    orgVaultService.resolveSecretsForRun.mockRejectedValue(new ServiceUnavailableException('VAULT_LOCKED'));

    await expect(controller.resolveSecrets('run-id-1', { secretRefIds: ['ref-1'] }, buildReq())).rejects.toMatchObject({ status: 503, message: 'VAULT_LOCKED' });
  });

  // -------------------------------------------------------------------------
  // 4. Service throws ForbiddenException → propagates 403
  // -------------------------------------------------------------------------
  it('propagates 403 ForbiddenException from service', async () => {
    orgVaultService.resolveSecretsForRun.mockRejectedValue(new ForbiddenException('RUNNER_ORG_MISMATCH'));

    await expect(controller.resolveSecrets('run-id-1', { secretRefIds: [] }, buildReq())).rejects.toMatchObject({ status: 403, message: 'RUNNER_ORG_MISMATCH' });
  });

  // -------------------------------------------------------------------------
  // 5. req.runner.boundOrganizationId is extracted and passed through
  // -------------------------------------------------------------------------
  it('extracts req.runner and passes it to resolveSecretsForRun', async () => {
    orgVaultService.resolveSecretsForRun.mockResolvedValue({ secrets: {} });

    const runner = { boundOrganizationId: 'org-on-prem-123' };
    await controller.resolveSecrets('run-id-onprem', { secretRefIds: [] }, buildReq(runner));

    expect(orgVaultService.resolveSecretsForRun).toHaveBeenCalledWith('run-id-onprem', [], { boundOrganizationId: 'org-on-prem-123' });
  });

  // -------------------------------------------------------------------------
  // 6. Cloud runner: req.runner absent → passes empty object to service
  // -------------------------------------------------------------------------
  it('passes empty runner object when req.runner is absent (cloud runner)', async () => {
    orgVaultService.resolveSecretsForRun.mockResolvedValue({ secrets: {} });

    await controller.resolveSecrets('run-id-cloud', { secretRefIds: [] }, buildReq(undefined));

    expect(orgVaultService.resolveSecretsForRun).toHaveBeenCalledWith('run-id-cloud', [], {});
  });
});
