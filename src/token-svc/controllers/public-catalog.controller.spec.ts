/**
 * Unit tests for PublicCatalogController.
 *
 * Strategy: mock TokenSvcClientService; bypass guards; call controller methods
 * directly. The key invariant under test is that both list methods wrap the
 * bare array returned by token-svc into a { items, nextCursor: null } envelope
 * so that token-svc-ui's `.data.items.map(...)` does not crash (CAT-1).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PublicCatalogController } from './public-catalog.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import type { PublicLlmDTO, PublicModelDTO } from '../dto/index.js';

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
    it('wraps bare array from token-svc into { items, nextCursor: null }', async () => {
      const llm: PublicLlmDTO = { slug: 'anthropic', displayName: 'Anthropic' };
      clientMock.adminGet.mockResolvedValueOnce([llm]);

      const result = await controller.llms();

      expect(result).toEqual({ items: [llm], nextCursor: null });
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/llms');
    });

    it('returns { items: [], nextCursor: null } when token-svc returns an empty array', async () => {
      clientMock.adminGet.mockResolvedValueOnce([]);

      const result = await controller.llms();

      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('propagates upstream errors to the caller', async () => {
      const err = new Error('upstream error');
      clientMock.adminGet.mockRejectedValueOnce(err);

      await expect(controller.llms()).rejects.toThrow(err);
    });
  });

  // ─── GET catalog/models ─────────────────────────────────────────────────────

  describe('GET models', () => {
    it('wraps bare array from token-svc into { items, nextCursor: null }', async () => {
      const model: PublicModelDTO = {
        llm: 'anthropic',
        slug: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        currentPrice: { inputMicroCentsPerToken: '300', outputMicroCentsPerToken: '1500', cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0', currency: 'USD', effectiveFrom: '2026-01-01T00:00:00.000Z' },
      };
      clientMock.adminGet.mockResolvedValueOnce([model]);

      const result = await controller.models();

      expect(result).toEqual({ items: [model], nextCursor: null });
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: undefined });
    });

    it('passes the llm query param through to token-svc', async () => {
      clientMock.adminGet.mockResolvedValueOnce([]);

      await controller.models('gpt-4o');

      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: 'gpt-4o' });
    });

    it('returns { items: [], nextCursor: null } when token-svc returns an empty array', async () => {
      clientMock.adminGet.mockResolvedValueOnce([]);

      const result = await controller.models('unknown-slug');

      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('propagates upstream errors to the caller', async () => {
      const err = new Error('upstream error');
      clientMock.adminGet.mockRejectedValueOnce(err);

      await expect(controller.models()).rejects.toThrow(err);
    });
  });
});
