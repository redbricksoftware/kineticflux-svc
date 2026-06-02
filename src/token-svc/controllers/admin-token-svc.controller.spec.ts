/**
 * Unit tests for AdminTokenSvcController — focused on the catalog list routes
 * added in CAT-2 and the corrected envelope type for modelPriceHistory (CAT-3).
 *
 * Strategy: mock TokenSvcClientService, KFEventEmitterV2, and ConfigService;
 * bypass guards; call controller methods directly. Permission-gating verified
 * via Reflect.getMetadata on the prototype method (same pattern as
 * org-token-svc.controller.spec.ts).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { AdminTokenSvcController } from './admin-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { ModelPriceRowDTO, PublicLlmDTO, PublicModelDTO, PublicModelPriceDTO } from '../dto/index.js';

describe('AdminTokenSvcController — catalog routes', () => {
  let controller: AdminTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet' | 'adminPost' | 'adminPut' | 'adminDelete' | 'adminPatch' | 'adminStream'>>;

  beforeEach(async () => {
    clientMock = {
      adminGet: jest.fn(),
      adminPost: jest.fn(),
      adminPut: jest.fn(),
      adminDelete: jest.fn(),
      adminPatch: jest.fn(),
      adminStream: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminTokenSvcController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('') } },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(AdminTokenSvcController);
  });

  // ─── CAT-2: GET admin/token-svc/catalog/llms ───────────────────────────────

  describe('GET catalog/llms (CAT-2)', () => {
    it('forwards the token-svc envelope unchanged (no double-wrap)', async () => {
      const llm: PublicLlmDTO = { id: 'llm-uuid-1', slug: 'anthropic', displayName: 'Anthropic' };
      const envelope = { items: [llm], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.listCatalogLlms();

      expect(result).toBe(envelope);
      expect(result.items[0].id).toBe('llm-uuid-1');
      expect(result.items[0].slug).toBe('anthropic');
      expect(result.nextCursor).toBeNull();
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/llms');
    });

    it('returns the empty-items envelope when token-svc returns { items: [], nextCursor: null }', async () => {
      const envelope = { items: [] as PublicLlmDTO[], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.listCatalogLlms();

      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.listCatalogLlms);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── CAT-2: GET admin/token-svc/catalog/models ────────────────────────────

  describe('GET catalog/models (CAT-2)', () => {
    it('forwards the token-svc envelope unchanged (no double-wrap)', async () => {
      const price: PublicModelPriceDTO = {
        id: 'price-uuid-1',
        modelId: 'model-uuid-1',
        inputMicroCentsPerToken: '300',
        outputMicroCentsPerToken: '1500',
        cacheWriteMicroCentsPerToken: '375',
        cacheReadMicroCentsPerToken: '30',
        currency: 'USD',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveTo: null,
      };
      const model: PublicModelDTO = {
        id: 'model-uuid-1',
        llmId: 'llm-uuid-1',
        slug: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        isActive: true,
        retiredAt: null,
        currentPrice: price,
        llm: { id: 'llm-uuid-1', slug: 'anthropic', displayName: 'Anthropic' },
      };
      const envelope = { items: [model], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.listCatalogModels();

      expect(result).toBe(envelope);
      expect(result.items[0].id).toBe('model-uuid-1');
      expect(result.items[0].llmId).toBe('llm-uuid-1');
      expect(result.items[0].isActive).toBe(true);
      expect(result.items[0].retiredAt).toBeNull();
      expect(result.items[0].llm?.slug).toBe('anthropic');
      expect(result.nextCursor).toBeNull();
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: undefined });
    });

    it('passes llm filter query param through to token-svc', async () => {
      const envelope = { items: [] as PublicModelDTO[], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      await controller.listCatalogModels('anthropic');

      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: 'anthropic' });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.listCatalogModels);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── CAT-3: GET admin/token-svc/catalog/models/:id/prices ─────────────────

  describe('GET catalog/models/:id/prices (CAT-3 — envelope passthrough)', () => {
    it('passes the { items, nextCursor } envelope through unchanged', async () => {
      const priceRow: ModelPriceRowDTO = {
        id: 'price-1',
        modelId: 'model-1',
        inputMicroCentsPerToken: '300',
        outputMicroCentsPerToken: '1500',
        cacheWriteMicroCentsPerToken: '0',
        cacheReadMicroCentsPerToken: '0',
        currency: 'USD',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveTo: null,
      };
      const envelope = { items: [priceRow], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.modelPriceHistory('model-1');

      expect(result).toBe(envelope);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/catalog/models/model-1/prices');
    });

    it('preserves a non-null nextCursor in the envelope', async () => {
      const envelope = { items: [], nextCursor: 'cursor-abc' };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.modelPriceHistory('model-1');

      expect(result).toEqual({ items: [], nextCursor: 'cursor-abc' });
    });
  });
});
