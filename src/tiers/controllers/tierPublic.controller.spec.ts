/**
 * Unit tests for TierPublicController — the org-member-facing (FLOW_READ)
 * published-tiers read. Mirrors TierRegistryAdminController's test strategy:
 * bypass guards, call the controller method directly, and verify
 * @RequirePermissions metadata via Reflect.getMetadata. Mocks
 * TierPublicViewService (the controller's sole dependency) rather than
 * TokenSvcClientService directly, since this controller delegates its
 * aggregate/mapping logic to that service.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { TierPublicListDTO } from '@kineticflux/shared-dto/tiers/tierPublicView.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { TierPublicController } from './tierPublic.controller.js';
import { TierPublicViewService } from '../services/tier-public-view.service.js';

describe('TierPublicController', () => {
  let controller: TierPublicController;
  let serviceMock: jest.Mocked<Pick<TierPublicViewService, 'listPublished'>>;

  const proto = TierPublicController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const permsOf = (fn: (...args: unknown[]) => unknown) => new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, fn);

  beforeEach(async () => {
    serviceMock = { listPublished: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TierPublicController],
      providers: [{ provide: TierPublicViewService, useValue: serviceMock }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(TierPublicController);
  });

  describe('GET organizations/:orgId/tiers/published', () => {
    it('delegates to TierPublicViewService.listPublished and returns its result', async () => {
      const list: TierPublicListDTO = {
        items: [
          {
            tierKey: TierKeyENUM.FOCUS,
            version: '1.0',
            usable: true,
            servableCapabilities: { maxContextTokens: 200_000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: false },
            slaProfile: { targetLatencyP50Ms: 1000, targetLatencyP95Ms: 3000 },
          },
        ],
        nextCursor: null,
      };
      serviceMock.listPublished.mockResolvedValueOnce(list);

      const result = await controller.listPublished('org-1');

      expect(result).toBe(list);
      expect(serviceMock.listPublished).toHaveBeenCalledTimes(1);
      expect(serviceMock.listPublished).toHaveBeenCalledWith('org-1');
    });

    it('is decorated with FLOW_READ permission', () => {
      expect(permsOf(proto.listPublished)).toEqual([PermissionENUM.FLOW_READ]);
    });
  });
});
