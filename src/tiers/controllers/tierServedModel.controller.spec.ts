/**
 * Unit tests for TierServedModelController — the per-run served-model
 * disclosure read (Flux B Task 20). Mirrors TierPublicController's test
 * strategy: bypass guards, call the controller method directly, and verify
 * @RequirePermissions metadata via Reflect.getMetadata. Mocks ServedModelService
 * (the controller's sole dependency) rather than its own collaborators.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { ServedModelDTO } from '@kineticflux/shared-dto/tiers/servedModel.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { TierServedModelController } from './tierServedModel.controller.js';
import { ServedModelService } from '../services/served-model.service.js';

const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';
const RUN_ID = '019e1c2e-5df4-7677-9bac-bed2516120a5';

describe('TierServedModelController', () => {
  let controller: TierServedModelController;
  let serviceMock: jest.Mocked<Pick<ServedModelService, 'getForRun'>>;

  const proto = TierServedModelController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const permsOf = (fn: (...args: unknown[]) => unknown) => new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, fn);

  beforeEach(async () => {
    serviceMock = { getForRun: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TierServedModelController],
      providers: [{ provide: ServedModelService, useValue: serviceMock }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(TierServedModelController);
  });

  describe('GET organizations/:orgId/runs/:flowRunId/served-models', () => {
    it('delegates to ServedModelService.getForRun with orgId + flowRunId and returns its result', async () => {
      const rows: ServedModelDTO[] = [{ vertexId: 'v1', tierKey: TierKeyENUM.FOCUS, tierVersion: '1.0', servedProvider: 'anthropic', servedModel: 'sonnet' }];
      serviceMock.getForRun.mockResolvedValueOnce(rows);

      const result = await controller.getForRun(ORG_ID, RUN_ID);

      expect(result).toBe(rows);
      expect(serviceMock.getForRun).toHaveBeenCalledWith(ORG_ID, RUN_ID);
    });

    it('returns an empty array as-is (opaque, not an error) when the service reports disclosure OFF', async () => {
      serviceMock.getForRun.mockResolvedValueOnce([]);
      const result = await controller.getForRun(ORG_ID, RUN_ID);
      expect(result).toEqual([]);
    });

    it('is decorated with TIER_MODEL_DISCLOSE permission', () => {
      expect(permsOf(proto.getForRun)).toEqual([PermissionENUM.TIER_MODEL_DISCLOSE]);
    });
  });
});
