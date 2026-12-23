/**
 * Unit tests for TierRegistryAdminController — the PLATFORM_ADMIN proxy onto
 * token-svc's tier-routing + catalog-capability admin surface. Mirrors
 * admin-token-svc.controller.spec.ts's strategy: mock TokenSvcClientService +
 * KFEventEmitterV2, bypass guards, call controller methods directly, and
 * verify @RequirePermissions metadata via Reflect.getMetadata.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import request from 'supertest';
import { httpServer } from '../../../test/helpers/http.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/tierRouting.dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/modelCapability.dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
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
  let module: TestingModule;
  let controller: TierRegistryAdminController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet' | 'adminPost' | 'adminPatch' | 'adminDelete'>>;
  let eventsMock: { emit: jest.Mock };

  const proto = TierRegistryAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const permsOf = (fn: (...args: unknown[]) => unknown) => new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, fn);

  beforeEach(async () => {
    clientMock = { adminGet: jest.fn(), adminPost: jest.fn(), adminPatch: jest.fn(), adminDelete: jest.fn() };
    eventsMock = { emit: jest.fn() };

    module = await Test.createTestingModule({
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

  it('a draft without a body, or with a list for one, is refused before token-svc is asked (svc-1008-07)', async () => {
    const app = module.createNestApplication();
    await app.init();
    try {
      for (const send of [() => request(httpServer(app)).post('/admin/token-svc/tier-routing'), () => request(httpServer(app)).patch(`/admin/token-svc/tier-routing/11111111-1111-4111-8111-111111111111`)]) {
        for (const req of [send(), send().send([])]) expect((await req).body).toMatchObject({ statusCode: 400, message: 'The body must be a JSON object' });
      }
      expect(clientMock.adminPost).not.toHaveBeenCalled();
      expect(clientMock.adminPatch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  describe('GET tier-routing/published', () => {
    it('proxies to the published tier-routing list', async () => {
      const view: TierRoutingViewDTO = {
        tierKey: TierKeyENUM.FOCUS,
        version: '1.0',
        status: 'PUBLISHED',
        candidates: [{ provider: 'anthropic', modelSlug: 'sonnet' }],
        capabilityFloor: { minContextTokens: 0, requiresToolCalling: false, requiresStructuredOutput: false, requiresVision: false } as never,
        slaProfile: { maxLatencyMs: 5000 } as never,
      };
      clientMock.adminGet.mockResolvedValueOnce({ items: [view], nextCursor: null });

      const result = await controller.listPublished();

      expect(result).toEqual({ items: [view], nextCursor: null });
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/tier-routing/published');
    });

    it('is decorated with TIER_VIEW permission', () => {
      expect(permsOf(proto.listPublished)).toEqual([PermissionENUM.TIER_VIEW]);
    });
  });

  describe('GET tier-routing/:id/margin-readout', () => {
    it('proxies to the margin-readout endpoint for the given id', async () => {
      const readout = [{ provider: 'anthropic', modelSlug: 'sonnet', capability: { ok: true }, margin: { blendedMarginBps: 4000, admissible: true } }];
      clientMock.adminGet.mockResolvedValueOnce(readout);

      const result = await controller.marginReadout('routing-1');

      expect(result).toBe(readout);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/tier-routing/routing-1/margin-readout');
    });

    it('is decorated with TIER_VIEW permission', () => {
      expect(permsOf(proto.marginReadout)).toEqual([PermissionENUM.TIER_VIEW]);
    });
  });

  describe('POST tier-routing', () => {
    it('forwards the body untouched and returns the created draft', async () => {
      const body = { tierKey: TierKeyENUM.FOCUS, version: '1.0', candidates: [{ provider: 'anthropic', modelSlug: 'sonnet' }], capabilityFloor: {}, slaProfile: {} };
      const created = { id: 'routing-1', ...body, status: 'DRAFT' };
      clientMock.adminPost.mockResolvedValueOnce(created);

      const result = await controller.createDraft(body, ADMIN_USER);

      expect(result).toBe(created);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/tier-routing', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('tier_registry.draft_created', { id: 'routing-1', tierKey: body.tierKey, version: body.version, ...ACTOR_FIELDS });
    });

    it('is decorated with TIER_CONFIGURE permission', () => {
      expect(permsOf(proto.createDraft)).toEqual([PermissionENUM.TIER_CONFIGURE]);
    });
  });

  describe('drafts (token-svc-017-03)', () => {
    it('lists them', async () => {
      const page = { items: [{ id: 'routing-1', status: 'DRAFT' }], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(page);
      expect(await controller.listDrafts()).toBe(page);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/tier-routing/drafts');
      expect(permsOf(proto.listDrafts)).toEqual([PermissionENUM.TIER_VIEW]);
    });

    it('forwards an edit and audits the names of the changed fields', async () => {
      const body = { candidates: [{ provider: 'anthropic', modelSlug: 'sonnet' }], expectedRevision: 2 };
      const row = { id: 'routing-1', tierKey: 'FOCUS', version: '1.0', status: 'DRAFT', ...body };
      clientMock.adminPatch.mockResolvedValueOnce(row);
      expect(await controller.updateDraft('routing-1', body, ADMIN_USER)).toBe(row);
      expect(clientMock.adminPatch).toHaveBeenCalledWith('/v1/admin/tier-routing/routing-1', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('tier_registry.draft_updated', { id: 'routing-1', tierKey: 'FOCUS', version: '1.0', fields: ['candidates'], ...ACTOR_FIELDS });
      expect(permsOf(proto.updateDraft)).toEqual([PermissionENUM.TIER_CONFIGURE]);
    });

    it('forwards a delete and audits it', async () => {
      clientMock.adminDelete.mockResolvedValueOnce({ id: 'routing-1', tierKey: 'FOCUS', version: '1.0' });
      await controller.deleteDraft('routing-1', ADMIN_USER);
      expect(clientMock.adminDelete).toHaveBeenCalledWith('/v1/admin/tier-routing/routing-1');
      expect(eventsMock.emit).toHaveBeenCalledWith('tier_registry.draft_deleted', { id: 'routing-1', tierKey: 'FOCUS', version: '1.0', ...ACTOR_FIELDS });
      expect(permsOf(proto.deleteDraft)).toEqual([PermissionENUM.TIER_CONFIGURE]);
    });

    it('audits nothing that token-svc refused', async () => {
      clientMock.adminDelete.mockRejectedValueOnce(new Error('409'));
      await expect(controller.deleteDraft('routing-1', ADMIN_USER)).rejects.toThrow('409');
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });
  });

  describe('POST tier-routing/:id/publish', () => {
    it('forwards the body and returns the published row', async () => {
      const body = { publishedBy: 'admin@kineticflux.com' };
      const published = { id: 'routing-1', tierKey: 'FOCUS', version: '1.0', status: 'PUBLISHED', publishedBy: body.publishedBy };
      clientMock.adminPost.mockResolvedValueOnce(published);

      const result = await controller.publish('routing-1', body, ADMIN_USER);

      expect(result).toBe(published);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/tier-routing/routing-1/publish', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('tier_registry.published', { id: 'routing-1', tierKey: 'FOCUS', version: '1.0', ...ACTOR_FIELDS });
    });

    it('is decorated with TIER_CONFIGURE permission', () => {
      expect(permsOf(proto.publish)).toEqual([PermissionENUM.TIER_CONFIGURE]);
    });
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
