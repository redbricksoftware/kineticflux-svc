/**
 * Unit tests for TierRegistryAdminController — the PLATFORM_ADMIN proxy onto
 * token-svc's catalog-capability admin surface. Mirrors
 * admin-token-svc.controller.spec.ts's strategy: mock TokenSvcClientService +
 * KFEventEmitterV2, bypass guards, call controller methods directly, and
 * verify @RequirePermissions metadata via Reflect.getMetadata.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/modelCapability.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { TierRegistryAdminController } from './tierRegistryAdmin.controller.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

// SVC-SEC-134: the tier-registry proxy now threads the acting admin into its
// audit emits. A PLATFORM_ADMIN principal → { actorUserId, actorRole } enrich.
const ADMIN_USER = {
  sub: 'admin-1',
  username: 'admin',
  tokenVersion: 0,
  mustChangePassword: false,
  userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
} as RequestUser;
const ACTOR_FIELDS = { actorUserId: 'admin-1', actorRole: 'PLATFORM_ADMIN' };

describe('TierRegistryAdminController', () => {
  let controller: TierRegistryAdminController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminPatch'>>;
  let eventsMock: { emit: jest.Mock };

  const proto = TierRegistryAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const permsOf = (fn: (...args: unknown[]) => unknown) => new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, fn);

  beforeEach(async () => {
    clientMock = { adminPatch: jest.fn() };
    eventsMock = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TierRegistryAdminController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: KFEventEmitterV2, useValue: eventsMock },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(TierRegistryAdminController);
  });

  describe('PATCH catalog/models/capabilities', () => {
    it('forwards provider/modelSlug as query params and the body, and returns the updated capabilities', async () => {
      const body = { maxContextTokens: 200000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
      const updated: ModelCapabilityDTO = { ...body };
      clientMock.adminPatch.mockResolvedValueOnce(updated);

      const result = await controller.updateModelCapabilities('anthropic', 'claude-sonnet-4-6', body, ADMIN_USER);

      expect(result).toBe(updated);
      expect(clientMock.adminPatch).toHaveBeenCalledWith('/v1/admin/catalog/models/capabilities', body, { provider: 'anthropic', modelSlug: 'claude-sonnet-4-6' });
      expect(eventsMock.emit).toHaveBeenCalledWith('tier_registry.model_capabilities.updated', { provider: 'anthropic', modelSlug: 'claude-sonnet-4-6', ...ACTOR_FIELDS });
    });

    it('is decorated with TIER_CONFIGURE permission', () => {
      expect(permsOf(proto.updateModelCapabilities)).toEqual([PermissionENUM.TIER_CONFIGURE]);
    });
  });
});
