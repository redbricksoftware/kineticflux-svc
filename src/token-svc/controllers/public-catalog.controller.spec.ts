/**
 * Unit tests for PublicCatalogController.
 *
 * Strategy: mock TokenSvcClientService; bypass guards; call controller methods
 * directly. The key invariant under test is that both list methods forward the
 * { items, nextCursor } envelope returned by token-svc unchanged (pass-through),
 * rather than double-wrapping it (CAT-1 fix).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PublicCatalogController } from './public-catalog.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import type { PublicLlmDTO, PublicModelDTO, PublicModelPriceDTO } from '../dto/index.js';

describe('PublicCatalogController', () => {
  let controller: PublicCatalogController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet'>>;

  beforeEach(async () => {
    clientMock = { adminGet: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PublicCatalogController],
      providers: [{ provide: TokenSvcClientService, useValue: clientMock }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(PublicCatalogController);
  });

  // ─── GET catalog/llms ──────────────────────────────────────────────────────

  describe('GET llms', () => {
    it('forwards the token-svc envelope unchanged (no double-wrap)', async () => {
      const llm: PublicLlmDTO = { id: 'llm-uuid-1', slug: 'anthropic', displayName: 'Anthropic' };
      const envelope = { items: [llm], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.llms();

      expect(result).toBe(envelope);
      expect(result.items[0].id).toBe('llm-uuid-1');
      expect(result.items[0].slug).toBe('anthropic');
      expect(result.nextCursor).toBeNull();
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/llms');
    });

    it('returns the empty-items envelope when token-svc returns { items: [], nextCursor: null }', async () => {
      const envelope = { items: [] as PublicLlmDTO[], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.llms();

      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('preserves a non-null nextCursor from the upstream envelope', async () => {
      const envelope = { items: [] as PublicLlmDTO[], nextCursor: 'cursor-xyz' };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.llms();

      expect(result.nextCursor).toBe('cursor-xyz');
    });

    it('propagates upstream errors to the caller', async () => {
      const err = new Error('upstream error');
      clientMock.adminGet.mockRejectedValueOnce(err);

      await expect(controller.llms()).rejects.toThrow(err);
    });
  });

  // ─── GET catalog/models ─────────────────────────────────────────────────────

  describe('GET models', () => {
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

      const result = await controller.models();

      expect(result).toBe(envelope);
      expect(result.items[0].id).toBe('model-uuid-1');
      expect(result.items[0].llmId).toBe('llm-uuid-1');
      expect(result.items[0].isActive).toBe(true);
      expect(result.items[0].retiredAt).toBeNull();
      expect(result.items[0].llm?.slug).toBe('anthropic');
      expect(result.nextCursor).toBeNull();
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: undefined });
    });

    it('passes the llm query param through to token-svc', async () => {
      const envelope = { items: [] as PublicModelDTO[], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      await controller.models('gpt-4o');

      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: 'gpt-4o' });
    });

    it('handles model with null currentPrice and null llm', async () => {
      const model: PublicModelDTO = {
        id: 'model-uuid-2',
        llmId: 'llm-uuid-2',
        slug: 'retired-model',
        displayName: 'Retired Model',
        isActive: false,
        retiredAt: '2025-12-01T00:00:00.000Z',
        currentPrice: null,
        llm: null,
      };
      const envelope = { items: [model], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.models('unknown-slug');

      expect(result.items[0].isActive).toBe(false);
      expect(result.items[0].currentPrice).toBeNull();
      expect(result.items[0].llm).toBeNull();
    });

    it('propagates upstream errors to the caller', async () => {
      const err = new Error('upstream error');
      clientMock.adminGet.mockRejectedValueOnce(err);

      await expect(controller.models()).rejects.toThrow(err);
    });
  });
});
