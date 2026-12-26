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
import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import http from 'node:http';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { AxiosResponse } from 'axios';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { AdminTokenSvcController } from './admin-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ReparentOrgDTO } from '../dto/index.js';
import type {
  ModelPriceRowDTO,
  PublicLlmDTO,
  PublicModelDTO,
  PublicModelPriceDTO,
  CreateOrgDTO,
  OrgRowDTO,
  UpdateOrgDTO,
  CreateOrgApiKeyDTO,
  OrgApiKeyIssuedDTO,
  UpdateOrgWebhooksDTO,
  OrgWebhooksDTO,
  CreateLlmDTO,
  LlmRowDTO,
  CreateModelDTO,
  ModelRowDTO,
  SetModelPriceDTO,
  BillingExportRunRowDTO,
} from '../dto/index.js';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { TokenApiKeyScopeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { TokenBillingExportStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { TierCreditRateDTO, PublishTierRateResponseDTO } from '@kineticflux/shared-dto/credit/tierCreditRate.dto';
import type { MarginReadoutDTO } from '@kineticflux/shared-dto/credit/marginReadout.dto';
import type { CreditReconciliationRowDTO } from '@kineticflux/shared-dto/credit/creditReconciliation.dto';
import { PlanKeyENUM } from '@kineticflux/shared-dto/enums/planKey.enum';
import type { SetEnterpriseTermsDTO } from '@kineticflux/shared-dto/billing/enterpriseTerms.dto';
import type { MintPromoCodeDTO } from '@kineticflux/shared-dto/billing/promoCode.dto';

describe('AdminTokenSvcController — catalog routes', () => {
  let controller: AdminTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet' | 'adminPost' | 'adminPut' | 'adminDelete' | 'adminPatch' | 'adminStream' | 'adminPostStream'>>;
  const eventsMock = { emit: jest.fn() };
  // The pricing routes gate on FLUX_PRICING_CONFIGURE, so their acting user is
  // not necessarily a PLATFORM_ADMIN — see the emit payloads' missing actorRole.
  const PRICING_ADMIN: RequestUser = { sub: 'cccccccc-cccc-cccc-cccc-cccccccccccc', username: 'pricing-ops', tokenVersion: 1, userPermissions: [], mustChangePassword: false };
  // SVC-SEC-141 (roulette 2026-08-16-admintokensv-1-1): the PLATFORM_ADMIN-gated
  // mutation routes below now thread auditActorFields(auditActorOf(user)) into
  // their audit emits — mirrors tierRegistryAdmin.controller.spec.ts's
  // ADMIN_USER/ACTOR_FIELDS pattern. A platform-scoped RoleMembership entry
  // (organizationId: null) resolves 'PLATFORM_ADMIN' via derivePlatformActorRole.
  const PLATFORM_ADMIN_USER: RequestUser = {
    sub: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    username: 'platform-admin-2',
    tokenVersion: 1,
    mustChangePassword: false,
    userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
  };
  const ACTOR_FIELDS = { actorUserId: PLATFORM_ADMIN_USER.sub, actorRole: 'PLATFORM_ADMIN' };

  beforeEach(async () => {
    clientMock = {
      adminGet: jest.fn(),
      adminPost: jest.fn(),
      adminPut: jest.fn(),
      adminDelete: jest.fn(),
      adminPatch: jest.fn(),
      adminStream: jest.fn(),
      adminPostStream: jest.fn(),
    };
    eventsMock.emit.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminTokenSvcController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: KFEventEmitterV2, useValue: eventsMock },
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

  // ─── T10: Org CRUD (roulette 2026-08-16-admintokensv-1-1/1-2) ─────────────

  describe('POST orgs', () => {
    it('forwards the body and emits token_svc.org.created naming the acting admin', async () => {
      const body: CreateOrgDTO = { name: 'Acme' };
      const row: OrgRowDTO = { id: 'org-1', name: 'Acme', emailRecipients: [], currency: 'USD', isActive: true, billingExportDayOfMonth: 1, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.createOrg(body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/organizations', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.org.created', { orgId: 'org-1', name: 'Acme', ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createOrg);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('PATCH orgs/:id', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    it('forwards the body and emits token_svc.org.updated naming the acting admin', async () => {
      const body: UpdateOrgDTO = { name: 'Acme Inc.' };
      const row: OrgRowDTO = { id: ORG, name: 'Acme Inc.', emailRecipients: [], currency: 'USD', isActive: true, billingExportDayOfMonth: 1, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-02T00:00:00.000Z' };
      clientMock.adminPatch.mockResolvedValueOnce(row);

      const result = await controller.updateOrg(ORG, body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.org.updated', { orgId: ORG, ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.updateOrg);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── Org hierarchy & encryption key ────────────────────────────────────────

  describe('Org hierarchy & encryption key routes', () => {
    const ORG = '550e8400-e29b-41d4-a716-446655440000';
    const PARENT = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const reflector = new Reflector();
    const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const permsOf = (name: string) => reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto[name]);

    it('GET orgs/:id/tree proxies to /v1/admin/organizations/:id/tree', async () => {
      const tree = { id: ORG, name: 'Root', emailRecipients: [], currency: 'USD', isActive: true, billingExportDayOfMonth: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', children: [] };
      clientMock.adminGet.mockResolvedValueOnce(tree);

      const result = await controller.getOrgTree(ORG);

      expect(result).toBe(tree);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/tree`);
      expect(permsOf('getOrgTree')).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });

    it('GET orgs/:id/descendants proxies to /v1/admin/organizations/:id/descendants', async () => {
      const envelope = { items: [{ id: ORG, name: 'Root', depth: 0, relativeDepth: 0 }], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.listOrgDescendants(ORG);

      expect(result).toBe(envelope);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/descendants`);
      expect(permsOf('listOrgDescendants')).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });

    it('POST orgs/:id/reparent accepts a valid UUID parentOrgId, forwards it, and emits token_svc.org.reparented', async () => {
      const body: ReparentOrgDTO = { parentOrgId: PARENT };
      const row: OrgRowDTO = { id: ORG, name: 'Child', emailRecipients: [], currency: 'USD', isActive: true, billingExportDayOfMonth: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.reparentOrg(ORG, body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/reparent`, { parentOrgId: PARENT });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.org.reparented', { orgId: ORG, parentOrgId: PARENT, ...ACTOR_FIELDS });
      expect(permsOf('reparentOrg')).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });

    it('POST orgs/:id/reparent accepts null parentOrgId (promote to root) and emits token_svc.org.reparented', async () => {
      const body: ReparentOrgDTO = { parentOrgId: null };
      const row: OrgRowDTO = { id: ORG, name: 'Root', emailRecipients: [], currency: 'USD', isActive: true, billingExportDayOfMonth: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.reparentOrg(ORG, body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/reparent`, { parentOrgId: null });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.org.reparented', { orgId: ORG, parentOrgId: null, ...ACTOR_FIELDS });
    });

    it('POST orgs/:id/reparent rejects invalid parentOrgId without proxying or emitting', async () => {
      for (const bad of ['not-a-uuid', '', 123, undefined, {}]) {
        await expect(controller.reparentOrg(ORG, { parentOrgId: bad } as unknown as ReparentOrgDTO, PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(clientMock.adminPost).not.toHaveBeenCalled();
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });

    it('ReparentOrgDTO validates null or UUID and rejects bad/missing values', async () => {
      expect(await validate(plainToInstance(ReparentOrgDTO, { parentOrgId: null }))).toHaveLength(0);
      expect(await validate(plainToInstance(ReparentOrgDTO, { parentOrgId: PARENT }))).toHaveLength(0);
      expect((await validate(plainToInstance(ReparentOrgDTO, { parentOrgId: 'not-a-uuid' }))).length).toBeGreaterThan(0);
      expect((await validate(plainToInstance(ReparentOrgDTO, {}))).length).toBeGreaterThan(0);
    });

    it('POST orgs/:id/reparent does not emit when upstream fails', async () => {
      clientMock.adminPost.mockRejectedValueOnce(new Error('cycle'));

      await expect(controller.reparentOrg(ORG, { parentOrgId: PARENT }, PLATFORM_ADMIN_USER)).rejects.toThrow('cycle');
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });

    it('GET orgs/:id/encryption-key proxies to /v1/organizations/:id/encryption-key', async () => {
      const status = { orgId: ORG, keyVersion: 1, kekId: 'kek-1', status: 'active' as const, createdAt: '2026-12-01T00:00:00.000Z', rotatedAt: null };
      clientMock.adminGet.mockResolvedValueOnce(status);

      const result = await controller.getOrgEncryptionKey(ORG);

      expect(result).toBe(status);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/organizations/${ORG}/encryption-key`);
      expect(permsOf('getOrgEncryptionKey')).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });

    it('POST orgs/:id/encryption-key/rotate proxies to /v1/organizations/:id/encryption-key/rotate and emits token_svc.org.encryption_key_rotated', async () => {
      const status = { orgId: ORG, keyVersion: 2, kekId: 'kek-2', status: 'active' as const, createdAt: '2026-12-01T00:00:00.000Z', rotatedAt: '2026-12-02T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(status);

      const result = await controller.rotateOrgEncryptionKey(ORG, PLATFORM_ADMIN_USER);

      expect(result).toBe(status);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/encryption-key/rotate`, {});
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.org.encryption_key_rotated', { orgId: ORG, keyVersion: 2, ...ACTOR_FIELDS });
      expect(permsOf('rotateOrgEncryptionKey')).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });

    it('POST orgs/:id/encryption-key/rotate does not emit when upstream fails', async () => {
      clientMock.adminPost.mockRejectedValueOnce(new Error('kms down'));

      await expect(controller.rotateOrgEncryptionKey(ORG, PLATFORM_ADMIN_USER)).rejects.toThrow('kms down');
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });
  });

  // ─── T11: API keys (roulette 2026-08-16-admintokensv-1-1/1-2) ─────────────

  describe('POST orgs/:id/api-keys', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const row: OrgApiKeyIssuedDTO = { id: 'key-1', keyPrefix: 'tok_live_AB', plaintext: 'tok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', name: 'primary', scope: TokenApiKeyScopeENUM.ORG, createdAt: '2026-08-01T00:00:00.000Z' };

    it('forwards the body and emits token_svc.api_key.issued naming the acting admin', async () => {
      const body: CreateOrgApiKeyDTO = { name: 'primary' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.issueOrgApiKey(ORG, body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/api-keys`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.api_key.issued', { orgId: ORG, keyId: 'key-1', keyPrefix: 'tok_live_AB', ...ACTOR_FIELDS });
    });

    it('never puts the plaintext key in the emitted event — only orgId/keyId/keyPrefix (+ actor)', async () => {
      const body: CreateOrgApiKeyDTO = { name: 'primary' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      await controller.issueOrgApiKey(ORG, body, PLATFORM_ADMIN_USER);

      const [, payload] = eventsMock.emit.mock.calls[eventsMock.emit.mock.calls.length - 1] as [string, Record<string, unknown>];
      expect(payload).toEqual({ orgId: ORG, keyId: 'key-1', keyPrefix: 'tok_live_AB', ...ACTOR_FIELDS });
      expect(Object.keys(payload)).not.toContain('plaintext');
      expect(JSON.stringify(payload)).not.toContain('tok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345');
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.issueOrgApiKey);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('DELETE orgs/:id/api-keys/:keyId', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const KEY_ID = '55555555-5555-5555-5555-555555555555';

    it('calls the delete and emits token_svc.api_key.revoked naming the acting admin', async () => {
      clientMock.adminDelete.mockResolvedValueOnce(undefined);

      await controller.revokeOrgApiKey(ORG, KEY_ID, PLATFORM_ADMIN_USER);

      expect(clientMock.adminDelete).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/api-keys/${KEY_ID}`);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.api_key.revoked', { orgId: ORG, keyId: KEY_ID, ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.revokeOrgApiKey);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── GET and PUT orgs/:id/webhooks ──────────────────────────────────────────────

  describe('GET and PUT orgs/:id/webhooks', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    // What serializeOrganization of token-svc answers, for the organization and for a changed webhook.
    const settings = { alertWebhookUrl: 'https://hooks.example.com/alerts', alertWebhookConfigured: true, billingWebhookUrl: null, billingWebhookConfigured: false, emailRecipients: ['ops@acme.com'], billingExportDayOfMonth: 1 };
    const organization = { id: ORG, name: 'Acme', ...settings, createdAt: '2026-12-01T00:00:00.000Z' };
    const webhooks: OrgWebhooksDTO = { orgId: ORG, ...settings };

    it('reads the webhook settings from the organization', async () => {
      clientMock.adminGet.mockResolvedValueOnce(organization);
      expect(await controller.getWebhooks(ORG)).toEqual(webhooks);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}`);
    });

    it('forwards the body and emits token_svc.webhooks.updated naming the acting admin', async () => {
      const body: UpdateOrgWebhooksDTO = { alertWebhookUrl: 'https://hooks.example.com/alerts' };
      clientMock.adminPut.mockResolvedValueOnce(organization);

      const result = await controller.putWebhooks(ORG, body, PLATFORM_ADMIN_USER);

      expect(result).toEqual(webhooks);
      expect(clientMock.adminPut).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/webhooks`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.webhooks.updated', { orgId: ORG, ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      for (const route of [proto.getWebhooks, proto.putWebhooks]) expect(reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, route)).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── T13: Catalog mutations (roulette 2026-08-16-admintokensv-1-1) ────────

  describe('POST catalog/llms', () => {
    it('forwards the body and emits token_svc.llm.created naming the acting admin', async () => {
      const body: CreateLlmDTO = { slug: 'anthropic', displayName: 'Anthropic' };
      const row: LlmRowDTO = { id: 'llm-1', slug: 'anthropic', displayName: 'Anthropic' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.createLlm(body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/catalog/llms', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.llm.created', { llmId: 'llm-1', slug: 'anthropic', ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createLlm);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('POST catalog/models', () => {
    it('forwards the body and emits token_svc.model.created naming the acting admin', async () => {
      const body: CreateModelDTO = { llmSlug: 'anthropic', slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' };
      const row: ModelRowDTO = { id: 'model-1', llmId: 'llm-1', slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isActive: true, retiredAt: null };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.createModel(body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/catalog/models', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.model.created', { modelId: 'model-1', llmId: 'llm-1', slug: 'claude-sonnet-4-6', ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createModel);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('POST catalog/models/:id/prices', () => {
    it('forwards the body and emits token_svc.model_price.set naming the acting admin', async () => {
      const body: SetModelPriceDTO = { inputMicroCentsPerToken: '300', outputMicroCentsPerToken: '1500', cacheWriteMicroCentsPerToken: '375', cacheReadMicroCentsPerToken: '30' };
      const row: ModelPriceRowDTO = {
        id: 'price-1',
        modelId: 'model-1',
        inputMicroCentsPerToken: '300',
        outputMicroCentsPerToken: '1500',
        cacheWriteMicroCentsPerToken: '375',
        cacheReadMicroCentsPerToken: '30',
        currency: 'USD',
        effectiveFrom: '2026-08-01T00:00:00.000Z',
        effectiveTo: null,
      };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.setModelPrice('model-1', body, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/catalog/models/model-1/prices', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.model_price.set', { modelId: 'model-1', priceId: 'price-1', ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.setModelPrice);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── T14: Billing-export trigger (roulette 2026-08-16-admintokensv-1-1/1-2) ─

  describe('POST orgs/:id/billing-export/run', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const row: BillingExportRunRowDTO = {
      id: 'run-1',
      orgId: ORG,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
      totalCostCents: '0',
      currency: 'USD',
      eventCount: 0,
      status: TokenBillingExportStatusENUM.PENDING,
      attempts: 0,
      lastError: null,
      deliveredAt: null,
      payloadHash: 'sha256:placeholder',
      createdAt: '2026-08-01T00:00:00.000Z',
    };

    it('accepts a valid YYYY-MM period, forwards it, and emits token_svc.billing_export.triggered naming the acting admin', async () => {
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.triggerBillingExport(ORG, '2026-04', PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/billing-export/run`, undefined, { period: '2026-04' });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.billing_export.triggered', { orgId: ORG, period: '2026-04', runId: 'run-1', ...ACTOR_FIELDS });
    });

    it('rejects a period that is not YYYY-MM with BadRequestException and does not proxy or emit', async () => {
      await expect(controller.triggerBillingExport(ORG, '2026-4', PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      await expect(controller.triggerBillingExport(ORG, '2026-13', PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      await expect(controller.triggerBillingExport(ORG, 'not-a-period', PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminPost).not.toHaveBeenCalled();
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.triggerBillingExport);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── Task 17b: POST admin/token-svc/credit/peg ─────────────────────────────

  describe('POST credit/peg', () => {
    it('forwards the body untouched and returns the created peg row', async () => {
      const body = { creditValueMicroCents: '990000', effectiveFrom: '2026-07-01T00:00:00.000Z', createdBy: 'ops' };
      const row = { id: 'peg-1', creditValueMicroCents: '990000', effectiveFrom: '2026-07-01T00:00:00.000Z', createdBy: 'ops', createdAt: '2026-07-06T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.setCreditPeg(body, PRICING_ADMIN);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/peg', body);
    });

    it('emits token_svc.credit_peg.set naming the acting admin (this write repriced every tenant)', async () => {
      const row = { id: 'peg-1', creditValueMicroCents: '990000', effectiveFrom: '2026-07-01T00:00:00.000Z', createdBy: 'ops', createdAt: '2026-07-06T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      await controller.setCreditPeg({ creditValueMicroCents: '990000' }, PRICING_ADMIN);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_peg.set', {
        pegId: 'peg-1',
        creditValueMicroCents: '990000',
        effectiveFrom: '2026-07-01T00:00:00.000Z',
        actorUserId: PRICING_ADMIN.sub,
      });
    });

    it('does not emit when the upstream write fails', async () => {
      clientMock.adminPost.mockRejectedValueOnce(new Error('token-svc down'));

      await expect(controller.setCreditPeg({ creditValueMicroCents: '1' }, PRICING_ADMIN)).rejects.toThrow('token-svc down');
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });

    it('is decorated with FLUX_PRICING_CONFIGURE permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.setCreditPeg);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);
    });
  });

  // ─── Task 17b: GET admin/token-svc/credit/peg ──────────────────────────────

  describe('GET credit/peg', () => {
    it('proxies to the currently-effective peg endpoint', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ creditValueMicroCents: '990000' });

      const result = await controller.getCreditPeg();

      expect(result).toEqual({ creditValueMicroCents: '990000' });
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/credit/peg');
    });

    it('is decorated with FLUX_PRICING_VIEW permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getCreditPeg);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_VIEW]);
    });
  });

  // ─── Flux D Task 9: PATCH admin/token-svc/orgs/:id/credit/policy ───────────

  describe('PATCH orgs/:id/credit/policy', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    it('forwards the full body (no field-level split — PLATFORM_ADMIN may set everything) and emits token_svc.credit_policy.updated naming the acting admin', async () => {
      const body = { billingMode: 'POSTPAID', overageCapCredits: '500', thresholdPercents: [50, 80] };
      const row = { orgId: ORG, billingMode: 'POSTPAID', billingPeriod: 'MONTHLY', allotmentCredits: '1000', overageCapCredits: '500', rolloverPercent: 0, thresholdPercents: [50, 80], negotiatedOverageRateMicroCents: null };
      clientMock.adminPatch.mockResolvedValueOnce(row);

      const result = await controller.updateCreditPolicy(ORG, body as never, PLATFORM_ADMIN_USER);

      expect(result).toBe(row);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_policy.updated', { orgId: ORG, ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.updateCreditPolicy);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── FLUX-UX-3 C2 (T5): POST admin/token-svc/orgs/:id/credit/grants ────────

  describe('POST orgs/:id/credit/grants (T5)', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const ADMIN: RequestUser = { sub: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', username: 'platform-admin', tokenVersion: 1, userPermissions: [], mustChangePassword: false };
    const body = { amountCredits: '500', reason: 'seed', idempotencyKey: 'ops-grant:1' };
    const row = {
      id: 'grant-1',
      orgId: ORG,
      source: 'ADJUSTMENT',
      amountCredits: '500',
      grantedAt: '2026-08-02T00:00:00.000Z',
      expiresAt: null,
      periodKey: null,
      metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: ADMIN.sub, reason: 'seed' },
      idempotencyKey: 'ops-grant:1',
      createdAt: '2026-08-02T00:00:00.000Z',
    };

    it('threads the acting admin userId (never caller-supplied) into the forwarded body and emits token_svc.credit_grant.created', async () => {
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.issueCreditGrant(ORG, body, ADMIN);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/grants`, { ...body, actorUserId: ADMIN.sub });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_grant.created', { orgId: ORG, grantId: 'grant-1', amountCredits: '500', actorUserId: ADMIN.sub, actorRole: 'PLATFORM_ADMIN' });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.issueCreditGrant);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── Task 17b: POST admin/token-svc/credit/tier-rates ──────────────────────

  describe('POST credit/tier-rates', () => {
    const draftRate: TierCreditRateDTO = {
      id: 'rate-1',
      tierKey: TierKeyENUM.FOCUS,
      version: '1.0',
      status: 'DRAFT',
      provider: 'anthropic',
      modelSlug: 'claude-sonnet-4-6',
      inPerCredit: 1000,
      outPerCredit: 200,
      cacheReadPerCredit: 4000,
      cacheWritePerCredit: 800,
      marginTargetBps: 3000,
      marginFloorBps: 1500,
      computedBlendedMarginBps: null,
      modelPriceIdAtPublish: null,
      notifyTenants: false,
      rateChangeNote: null,
      publishedAt: null,
      publishedBy: null,
      createdAt: '2026-07-06T00:00:00.000Z',
    };

    it('forwards the body untouched and returns the created draft rate', async () => {
      const body = { tierKey: TierKeyENUM.FOCUS, version: '1.0', provider: 'anthropic', modelSlug: 'claude-sonnet-4-6', inPerCredit: 1000, outPerCredit: 200, cacheReadPerCredit: 4000, cacheWritePerCredit: 800 };
      clientMock.adminPost.mockResolvedValueOnce(draftRate);

      const result = await controller.createTierRate(body, PRICING_ADMIN);

      expect(result).toBe(draftRate);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/tier-rates', body);
    });

    it('emits token_svc.tier_rate.created with the rate identity and the acting admin', async () => {
      clientMock.adminPost.mockResolvedValueOnce(draftRate);

      await controller.createTierRate({ tierKey: TierKeyENUM.FOCUS }, PRICING_ADMIN);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.tier_rate.created', {
        rateId: 'rate-1',
        tierKey: TierKeyENUM.FOCUS,
        version: '1.0',
        actorUserId: PRICING_ADMIN.sub,
      });
    });

    it('is decorated with FLUX_PRICING_CONFIGURE permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createTierRate);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);
    });
  });

  describe('drafts of tier rates (web-032-02)', () => {
    const permsOf = (method: keyof AdminTokenSvcController) => new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, AdminTokenSvcController.prototype[method]);

    it('lists them', async () => {
      const page = { items: [{ id: 'rate-1', status: 'DRAFT' }], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(page);
      expect(await controller.tierRateDrafts()).toBe(page);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/credit/tier-rates/drafts');
      expect(permsOf('tierRateDrafts')).toEqual([PermissionENUM.FLUX_PRICING_VIEW]);
    });

    it('forwards an edit and audits the names of the changed fields', async () => {
      const row = { id: 'rate-1', tierKey: 'FOCUS', version: '1.0', status: 'DRAFT', inPerCredit: 7 };
      clientMock.adminPatch.mockResolvedValueOnce(row);
      expect(await controller.updateTierRate('rate-1', { inPerCredit: 7 }, PRICING_ADMIN)).toBe(row);
      expect(clientMock.adminPatch).toHaveBeenCalledWith('/v1/admin/credit/tier-rates/rate-1', { inPerCredit: 7 });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.tier_rate.draft_updated', { rateId: 'rate-1', tierKey: 'FOCUS', version: '1.0', fields: ['inPerCredit'], actorUserId: PRICING_ADMIN.sub });
      expect(permsOf('updateTierRate')).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);
    });

    it('forwards a delete and audits it, but not one that token-svc refused', async () => {
      clientMock.adminDelete.mockResolvedValueOnce({ id: 'rate-1', tierKey: 'FOCUS', version: '1.0' });
      await controller.deleteTierRate('rate-1', PRICING_ADMIN);
      expect(clientMock.adminDelete).toHaveBeenCalledWith('/v1/admin/credit/tier-rates/rate-1');
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.tier_rate.draft_deleted', { rateId: 'rate-1', tierKey: 'FOCUS', version: '1.0', actorUserId: PRICING_ADMIN.sub });
      expect(permsOf('deleteTierRate')).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);

      eventsMock.emit.mockClear();
      clientMock.adminDelete.mockRejectedValueOnce(new Error('409'));
      await expect(controller.deleteTierRate('rate-1', PRICING_ADMIN)).rejects.toThrow('409');
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });
  });

  // ─── Task 17b: POST admin/token-svc/credit/tier-rates/:id/publish ──────────

  describe('POST credit/tier-rates/:id/publish', () => {
    const response: PublishTierRateResponseDTO = {
      rate: {
        id: 'rate-1',
        tierKey: TierKeyENUM.FOCUS,
        version: '1.0',
        status: 'PUBLISHED',
        provider: 'anthropic',
        modelSlug: 'claude-sonnet-4-6',
        inPerCredit: 1000,
        outPerCredit: 200,
        cacheReadPerCredit: 4000,
        cacheWritePerCredit: 800,
        marginTargetBps: 3000,
        marginFloorBps: 1500,
        computedBlendedMarginBps: 3200,
        modelPriceIdAtPublish: 'price-1',
        notifyTenants: false,
        rateChangeNote: null,
        publishedAt: '2026-07-06T00:00:00.000Z',
        publishedBy: 'ops@kineticflux.com',
        createdAt: '2026-07-05T00:00:00.000Z',
      },
      marginReadout: {
        costPerCreditMicroCents: { input: 100, output: 500, cacheRead: 10, cacheWrite: 200 },
        perTypeMarginBps: { input: 3000, output: 3200, cacheRead: 2900, cacheWrite: 3100 },
        blendedMarginBps: 3200,
        hasPrice: true,
      },
    };

    it('forwards the body untouched and returns { rate, marginReadout }', async () => {
      const body = { publishedBy: 'ops@kineticflux.com' };
      clientMock.adminPost.mockResolvedValueOnce(response);

      const result = await controller.publishTierRate('rate-1', body, PRICING_ADMIN);

      expect(result).toBe(response);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/tier-rates/rate-1/publish', body);
    });

    it('emits token_svc.tier_rate.published with the snapshotted blended margin and the acting admin', async () => {
      clientMock.adminPost.mockResolvedValueOnce(response);

      await controller.publishTierRate('rate-1', { publishedBy: 'ops@kineticflux.com' }, PRICING_ADMIN);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.tier_rate.published', {
        rateId: 'rate-1',
        tierKey: TierKeyENUM.FOCUS,
        version: '1.0',
        blendedMarginBps: 3200,
        actorUserId: PRICING_ADMIN.sub,
      });
    });

    it('still emits (with null rate fields) when token-svc answers an unexpected shape — a committed publish must not 500 here', async () => {
      clientMock.adminPost.mockResolvedValueOnce({});

      await expect(controller.publishTierRate('rate-9', {}, PRICING_ADMIN)).resolves.toEqual({});

      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.tier_rate.published', {
        rateId: 'rate-9',
        tierKey: null,
        version: null,
        blendedMarginBps: null,
        actorUserId: PRICING_ADMIN.sub,
      });
    });

    it('is decorated with FLUX_PRICING_CONFIGURE permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.publishTierRate);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);
    });
  });

  // ─── Task 17b: GET admin/token-svc/credit/tier-rates/:id/margin-readout ────

  describe('GET credit/tier-rates/:id/margin-readout', () => {
    it('proxies to the margin-readout endpoint for the given tier rate id', async () => {
      const readout: MarginReadoutDTO = {
        costPerCreditMicroCents: { input: 100, output: 500, cacheRead: 10, cacheWrite: 200 },
        perTypeMarginBps: { input: 3000, output: 3200, cacheRead: 2900, cacheWrite: 3100 },
        blendedMarginBps: 3200,
        hasPrice: true,
      };
      clientMock.adminGet.mockResolvedValueOnce(readout);

      const result = await controller.tierRateMarginReadout('rate-1');

      expect(result).toBe(readout);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/credit/tier-rates/rate-1/margin-readout');
    });

    it('is decorated with FLUX_PRICING_VIEW permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.tierRateMarginReadout);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_VIEW]);
    });
  });

  // ─── Task 17b: GET admin/token-svc/credit/reconciliation ───────────────────

  describe('GET credit/reconciliation', () => {
    const rows: CreditReconciliationRowDTO[] = [{ key: 'FOCUS', creditsMicro: '1000000', costCents: '500', revenueMicroCents: '990000', realizedMarginBps: 3200 }];

    it('forwards orgId/from/to/groupBy as query params', async () => {
      clientMock.adminGet.mockResolvedValueOnce(rows);

      const result = await controller.creditReconciliation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 'tier');

      expect(result).toBe(rows);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/credit/reconciliation', { orgId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z', groupBy: 'tier' });
    });

    it('allows all query params to be omitted', async () => {
      clientMock.adminGet.mockResolvedValueOnce(rows);

      await controller.creditReconciliation(undefined, undefined, undefined, undefined);

      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/credit/reconciliation', { orgId: undefined, from: undefined, to: undefined, groupBy: undefined });
    });

    it('throws BadRequestException when from is not a valid ISO date — does not proxy', async () => {
      await expect(controller.creditReconciliation(undefined, 'not-a-date', undefined, undefined)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when to is not a valid ISO date — does not proxy', async () => {
      await expect(controller.creditReconciliation(undefined, undefined, 'not-a-date', undefined)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('is decorated with FLUX_PRICING_VIEW permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.creditReconciliation);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_VIEW]);
    });
  });

  // ─── Task 7 (Flux Credit C): billing platform-admin proxy ──────────────────

  describe('GET billing/plans', () => {
    it('proxies to /v1/admin/billing/plans', async () => {
      const envelope = { items: [{ key: PlanKeyENUM.TEAM }, { key: PlanKeyENUM.ENTERPRISE }] };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      const result = await controller.billingPlans();

      expect(result).toBe(envelope);
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/billing/plans');
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingPlans);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('PATCH billing/plans/:key', () => {
    it('proxies the body to /v1/admin/billing/plans/:key and emits an event naming the acting admin', async () => {
      const updated = { key: PlanKeyENUM.TEAM, active: false };
      clientMock.adminPatch.mockResolvedValueOnce(updated);

      const result = await controller.updateBillingPlan(PlanKeyENUM.TEAM, { active: false }, PLATFORM_ADMIN_USER);

      expect(result).toBe(updated);
      expect(clientMock.adminPatch).toHaveBeenCalledWith('/v1/admin/billing/plans/TEAM', { active: false });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.billing_plan.updated', { key: PlanKeyENUM.TEAM, ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.updateBillingPlan);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('PUT billing/organizations/:orgId/enterprise-terms', () => {
    const orgId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const body: SetEnterpriseTermsDTO = {
      allotmentCredits: '1000000',
      billingPeriod: 'ANNUALLY',
      billingMode: 'PREPAID',
      overageCapCredits: null,
      negotiatedOverageRateMicroCents: null,
      rolloverPercent: 10,
      thresholdPercents: [80, 100],
    };

    it('proxies the body to /v1/admin/billing/organizations/:orgId/enterprise-terms and emits an event naming the acting admin', async () => {
      const updated = { ...body };
      clientMock.adminPut.mockResolvedValueOnce(updated);

      const result = await controller.setEnterpriseTerms(orgId, body as unknown as Record<string, unknown>, PLATFORM_ADMIN_USER);

      expect(result).toBe(updated);
      expect(clientMock.adminPut).toHaveBeenCalledWith(`/v1/admin/billing/organizations/${orgId}/enterprise-terms`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.enterprise_terms.updated', { orgId, ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.setEnterpriseTerms);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('DELETE billing/organizations/:orgId/enterprise-terms (D74 c, token-svc-006-06)', () => {
    const orgId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    it('ends the plan at token-svc, and emits an event of its own that names the acting admin', async () => {
      await controller.endEnterprisePlan(orgId, PLATFORM_ADMIN_USER);
      expect(clientMock.adminDelete).toHaveBeenCalledWith(`/v1/admin/billing/organizations/${orgId}/enterprise-terms`);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.enterprise_plan.ended', { orgId, ...ACTOR_FIELDS });
    });

    it('emits nothing when token-svc refuses', async () => {
      clientMock.adminDelete.mockRejectedValueOnce(new Error('409'));
      await expect(controller.endEnterprisePlan(orgId, PLATFORM_ADMIN_USER)).rejects.toThrow('409');
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      expect(new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, proto.endEnterprisePlan)).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── CSV stream pass-through: svc-34-F1 teardown branches ──────────────────
  // Driven through a REAL node:http server so `res` is a genuine ServerResponse
  // over a real socket: header buffering, `headersSent`, and the client's view
  // of the response are the actual runtime ones, not a double's approximation.
  // Only the token-svc client is mocked (it is the upstream we are simulating).
  describe('GET orgs/:id/exports/:exportId.csv — upstream error + client disconnect', () => {
    const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const EXPORT_ID = '33333333-3333-3333-3333-333333333333';
    let server: http.Server;
    let baseUrl: string;
    /** The Readable the mocked client hands the controller for the next request. */
    let upstream: Readable;
    /**
     * Runs once the handler has attached its listeners and started the pipe.
     * A test must NOT fail the stream on a timer: under a loaded parallel run
     * the timer can fire before the request even reaches the handler, and an
     * 'error' with no listener yet is an unhandled throw.
     */
    let afterPipe: (() => void) | undefined;

    beforeAll(async () => {
      server = http.createServer((_req, res) => {
        // Express adds `status()`; everything else the handler touches is stock
        // ServerResponse.
        const expressish = res as unknown as Response;
        (expressish as unknown as { status: (code: number) => Response }).status = (code: number) => {
          res.statusCode = code;
          return expressish;
        };
        clientMock.adminStream.mockResolvedValueOnce({
          data: upstream,
          headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="export.csv"' },
        } as unknown as AxiosResponse<Readable>);
        void controller.exportCsv(ORG, EXPORT_ID, expressish).then(() => afterPipe?.());
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
      afterPipe = undefined;
    });

    afterAll(async () => {
      // Aborted requests leave half-open sockets that would hold close() open.
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    function get(): Promise<{ res: http.IncomingMessage; body: string }> {
      return new Promise((resolve, reject) => {
        const req = http.get(`${baseUrl}/export`, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (body += c));
          res.on('end', () => resolve({ res, body }));
          res.on('error', () => resolve({ res, body }));
        });
        req.on('error', reject);
      });
    }

    it('retracts the CSV headers before the 502 when the upstream errors before anything is flushed', async () => {
      upstream = new Readable({ read() {} });
      afterPipe = () => upstream.destroy(new Error('upstream blew up'));

      const { res, body } = await get();

      expect(res.statusCode).toBe(502);
      // Without the retraction the browser saves this "upstream error" text as
      // <exportId>.csv — a download that looks like a real export.
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(body).toBe('upstream error');
      expect(upstream.destroyed).toBe(true);
    });

    it('destroys the response (no 502 rewrite) when the upstream errors after headers are on the wire', async () => {
      upstream = new Readable({ read() {} });
      upstream.push('id,cost\n');
      // Error only once the first chunk has actually reached the client, so
      // headersSent is genuinely true by then.
      const done = new Promise<{ res: http.IncomingMessage; body: string }>((resolve, reject) => {
        const req = http.get(`${baseUrl}/export`, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            body += c;
            upstream.destroy(new Error('upstream blew up mid-transfer'));
          });
          res.on('close', () => resolve({ res, body }));
          res.on('error', () => resolve({ res, body }));
        });
        req.on('error', reject);
      });

      const { res, body } = await done;

      // Headers were already committed as a CSV download — the honest signal is
      // a truncated body, not a 502 with a rewritten content-type.
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['content-disposition']).toBe('attachment; filename="export.csv"');
      expect(body).toBe('id,cost\n');
      expect(res.complete).toBe(false);
    });

    it('destroys the upstream Readable when the client disconnects mid-download', async () => {
      upstream = new Readable({ read() {} });
      upstream.push('id,cost\n');

      await new Promise<void>((resolve, reject) => {
        const watchdog = setTimeout(() => reject(new Error('client never received data')), 5000);
        const settle = () => {
          clearTimeout(watchdog);
          resolve();
        };
        const req = http.get(`${baseUrl}/export`, (res) => {
          res.on('data', () => req.destroy());
          res.on('close', settle);
        });
        req.on('error', settle);
      });
      // The 'close' handler fires on the next tick after the socket tears down.
      await new Promise((r) => setTimeout(r, 50));

      expect(upstream.destroyed).toBe(true);
    });
  });

  describe('POST billing/promo-codes', () => {
    it('proxies the body to /v1/admin/billing/promo-codes and emits an event carrying the code + the acting admin', async () => {
      const body: MintPromoCodeDTO = { percentOff: 20, code: 'LAUNCH20' };
      const created = { id: 'promo_1', code: 'LAUNCH20', couponId: 'coupon_1', active: true };
      clientMock.adminPost.mockResolvedValueOnce(created);

      const result = await controller.mintPromoCode(body as unknown as Record<string, unknown>, PLATFORM_ADMIN_USER);

      expect(result).toBe(created);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/billing/promo-codes', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.promo_code.minted', { code: 'LAUNCH20', ...ACTOR_FIELDS });
    });

    it('narrows a non-string code defensively rather than emitting [object Object] or throwing (roulette 1-3: body is Record<string, unknown>, not a validated DTO)', async () => {
      const body = { percentOff: 20, code: 42 } as unknown as MintPromoCodeDTO;
      const created = { id: 'promo_2', code: '42', couponId: 'coupon_2', active: true };
      clientMock.adminPost.mockResolvedValueOnce(created);

      await controller.mintPromoCode(body as unknown as Record<string, unknown>, PLATFORM_ADMIN_USER);

      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.promo_code.minted', { code: '42', ...ACTOR_FIELDS });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.mintPromoCode);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  // ─── Extended BFF proxy routes ─────────────────────────────────────────────

  describe('extended BFF proxy routes', () => {
    const ORG = '11111111-1111-1111-1111-111111111111';
    const ID2 = '22222222-2222-2222-2222-222222222222';
    const reflector = new Reflector();
    const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const permsOf = (name: string) => reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto[name]);

    it('preserves alertEventFilter when returned by token-svc webhooks endpoints', async () => {
      const orgWithFilter = {
        id: ORG,
        alertWebhookUrl: 'https://hooks.example.com/alerts',
        alertWebhookConfigured: true,
        alertEventFilter: [WebhookEventTypeENUM.CREDIT_THRESHOLD_REACHED],
        billingWebhookUrl: null,
        billingWebhookConfigured: false,
        emailRecipients: ['ops@example.com'],
        billingExportDayOfMonth: 1,
      };
      clientMock.adminGet.mockResolvedValueOnce(orgWithFilter);
      expect(await controller.getWebhooks(ORG)).toEqual({
        orgId: ORG,
        alertWebhookUrl: 'https://hooks.example.com/alerts',
        alertWebhookConfigured: true,
        alertEventFilter: [WebhookEventTypeENUM.CREDIT_THRESHOLD_REACHED],
        billingWebhookUrl: null,
        billingWebhookConfigured: false,
        emailRecipients: ['ops@example.com'],
        billingExportDayOfMonth: 1,
      });
    });

    it('proxies webhook deliveries, replay, and test ping', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], nextCursor: null });
      await controller.listWebhookDeliveries(ORG, '20', 'cur1', 'webhook.test', 'DELIVERED');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/webhooks/deliveries`, {
        limit: '20',
        cursor: 'cur1',
        eventType: 'webhook.test',
        status: 'DELIVERED',
      });

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.replayWebhookDelivery(ORG, ID2, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/webhooks/deliveries/${ID2}/replay`, {});
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.webhook_delivery.replayed', { orgId: ORG, deliveryId: ID2, ...ACTOR_FIELDS });

      clientMock.adminPost.mockResolvedValueOnce({ delivered: true });
      await controller.testWebhook(ORG, { message: 'hi' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/webhooks/test`, { message: 'hi' });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.webhook.tested', { orgId: ORG, ...ACTOR_FIELDS });

      for (const fn of ['listWebhookDeliveries', 'replayWebhookDelivery', 'testWebhook']) {
        expect(permsOf(fn)).toEqual([PermissionENUM.PLATFORM_ADMIN]);
      }
    });

    it('proxies usage limit, rollups, breakdown, credit policy GET, metering PUT, grants GET', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.adminListUsage(ORG, '2026-12-01', '2026-12-31', 'c1', '50');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage`, {
        from: '2026-12-01',
        to: '2026-12-31',
        cursor: 'c1',
        limit: '50',
      });

      clientMock.adminGet.mockResolvedValueOnce({ days: [] });
      await controller.adminUsageRollups(ORG, '2026-12-01', '2026-12-31', 'day');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/rollups`, { from: '2026-12-01', to: '2026-12-31', granularity: 'day' });
      await expect(controller.adminUsageRollups(ORG, 'bad-date', '2026-12-31')).rejects.toThrow(BadRequestException);

      clientMock.adminGet.mockResolvedValueOnce({ rows: [] });
      await controller.adminUsageBreakdown(ORG, '2026-12-01', '2026-12-31', 'VENDOR');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/breakdown`, { from: '2026-12-01', to: '2026-12-31', by: 'VENDOR' });

      clientMock.adminGet.mockResolvedValueOnce({ orgId: ORG });
      await controller.getCreditPolicy(ORG);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`);

      clientMock.adminPut.mockResolvedValueOnce({ metered: false, changed: true });
      await controller.setCreditMetering(ORG, { metered: false, reason: 'test' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPut).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/metering`, { metered: false, reason: 'test' });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_metering.updated', { orgId: ORG, ...ACTOR_FIELDS });

      clientMock.adminGet.mockResolvedValueOnce({ items: [], nextCursor: null });
      await controller.listCreditGrants(ORG, '10', 'cur');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/grants`, { limit: '10', cursor: 'cur' });
    });

    it('proxies credit rate cards with FLUX_PRICING_VIEW/CONFIGURE permissions', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], nextCursor: null });
      await controller.listCreditRateCards('PUBLISHED', 'openai', 'gpt-4o');
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/credit/rate-cards', { status: 'PUBLISHED', llmSlug: 'openai', modelSlug: 'gpt-4o' });

      clientMock.adminGet.mockResolvedValueOnce({ id: ID2 });
      await controller.getCreditRateCard(ID2);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/credit/rate-cards/${ID2}`);

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createCreditRateCard({ slug: 's' }, PRICING_ADMIN);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/rate-cards', { slug: 's' });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_rate_card.created', { rateCardId: ID2, actorUserId: PRICING_ADMIN.sub });

      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updateCreditRateCard(ID2, { displayName: 'x' }, PRICING_ADMIN);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/credit/rate-cards/${ID2}`, { displayName: 'x' });

      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.deleteCreditRateCard(ID2, PRICING_ADMIN);
      expect(clientMock.adminDelete).toHaveBeenCalledWith(`/v1/admin/credit/rate-cards/${ID2}`);

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.publishCreditRateCard(ID2, {}, PRICING_ADMIN);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/credit/rate-cards/${ID2}/publish`, {});

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.retireCreditRateCard(ID2, {}, PRICING_ADMIN);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/credit/rate-cards/${ID2}/retire`, {});

      clientMock.adminGet.mockResolvedValueOnce({ marginBps: 2000 });
      await controller.creditRateCardMarginReadout(ID2);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/credit/rate-cards/${ID2}/margin-readout`);

      for (const fn of ['listCreditRateCards', 'getCreditRateCard', 'creditRateCardMarginReadout']) {
        expect(permsOf(fn)).toEqual([PermissionENUM.FLUX_PRICING_VIEW]);
      }
      for (const fn of ['createCreditRateCard', 'updateCreditRateCard', 'deleteCreditRateCard', 'publishCreditRateCard', 'retireCreditRateCard']) {
        expect(permsOf(fn)).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);
      }
    });

    it('proxies meters, rate cards, events, fees, caps, and cross-org rating', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listMeters();
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/meters');

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createMeter({ slug: 'api_calls' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/meters', { slug: 'api_calls' });

      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updateMeter(ID2, { displayName: 'API' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/meters/${ID2}`, { displayName: 'API' });

      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listMeterRateCards(ID2);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/meters/${ID2}/rate-cards`);

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createMeterRateCard(ID2, { pricingModel: 'PER_UNIT' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/meters/${ID2}/rate-cards`, { pricingModel: 'PER_UNIT' });

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.publishMeterRateCard(ID2, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/meters/rate-cards/${ID2}/publish`, {});

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.retireMeterRateCard(ID2, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/meters/rate-cards/${ID2}/retire`, {});

      clientMock.adminPost.mockResolvedValueOnce({ totalUsd: '$1.00' });
      await controller.simulateMeterRateCard(ID2, { quantity: '10' });
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/meters/rate-cards/${ID2}/simulate`, { quantity: '10' });

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.recordMeterEvent({ orgId: ORG }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/meter-events', { orgId: ORG });

      clientMock.adminPost.mockResolvedValueOnce({ succeededCount: 1, failedCount: 0 });
      await controller.recordMeterEventBatch({ events: [] }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/meter-events/batch', { events: [] });

      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listOrgMeterEvents(ORG, 'api_calls', '2026-12-01', '2026-12-31', '10', 'c');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/meter-events`, {
        meterSlug: 'api_calls',
        from: '2026-12-01',
        to: '2026-12-31',
        limit: '10',
        cursor: 'c',
      });

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.voidOrgMeterEvent(ORG, ID2, { reason: 'dup' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/meter-events/${ID2}/void`, { reason: 'dup' });

      clientMock.adminGet.mockResolvedValueOnce({});
      await controller.orgRatingSummary(ORG, '2026-12-01', '2026-12-31');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/rating-summary`, { from: '2026-12-01', to: '2026-12-31' });

      clientMock.adminGet.mockResolvedValueOnce({});
      await controller.orgMeterBreakdown(ORG, 'api_calls', '2026-12-01', '2026-12-31', 'day', 'region');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/meter-usage/breakdown`, {
        meterSlug: 'api_calls',
        from: '2026-12-01',
        to: '2026-12-31',
        granularity: 'day',
        groupBy: 'region',
      });

      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listOrgFeeSchedules(ORG);
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createOrgFeeSchedule(ORG, { name: 'Base' }, PLATFORM_ADMIN_USER);
      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updateOrgFeeSchedule(ORG, ID2, { name: 'Base2' }, PLATFORM_ADMIN_USER);
      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.deleteOrgFeeSchedule(ORG, ID2, PLATFORM_ADMIN_USER);

      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listOrgMeterCaps(ORG);
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createOrgMeterCap(ORG, { meterSlug: 'api_calls' }, PLATFORM_ADMIN_USER);
      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updateOrgMeterCap(ORG, ID2, { enforceHardCap: true }, PLATFORM_ADMIN_USER);
      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.deleteOrgMeterCap(ORG, ID2, PLATFORM_ADMIN_USER);

      clientMock.adminGet.mockResolvedValueOnce({});
      await controller.crossOrgRatingSummary('2026-12-01', '2026-12-31', 'true');
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/rating/cross-org-summary', {
        from: '2026-12-01',
        to: '2026-12-31',
        onlyActive: 'true',
      });
    });

    it('proxies plans, org plan assignment, entitlements, billing targets & submissions', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listPlans();
      clientMock.adminGet.mockResolvedValueOnce({ id: ID2 });
      await controller.getPlan(ID2);
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createPlan({ slug: 'pro' }, PLATFORM_ADMIN_USER);
      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updatePlan(ID2, { name: 'Pro' }, PLATFORM_ADMIN_USER);
      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.deletePlan(ID2, PLATFORM_ADMIN_USER);

      clientMock.adminGet.mockResolvedValueOnce(null);
      await controller.getOrgPlan(ORG);
      clientMock.adminPut.mockResolvedValueOnce({ planId: ID2 });
      await controller.assignOrgPlan(ORG, { planId: ID2 }, PLATFORM_ADMIN_USER);
      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.unassignOrgPlan(ORG, PLATFORM_ADMIN_USER);
      clientMock.adminGet.mockResolvedValueOnce({});
      await controller.getOrgEntitlements(ORG);

      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listFeatures();
      clientMock.adminGet.mockResolvedValueOnce({ id: ID2 });
      await controller.getFeature(ID2);
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createFeature({ key: 'supportTier', name: 'Support tier', valueType: 'single_select', options: ['email', 'priority'] }, PLATFORM_ADMIN_USER);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.feature.created', { featureId: ID2, ...ACTOR_FIELDS });
      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updateFeature(ID2, { name: 'Support Tier' }, PLATFORM_ADMIN_USER);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.feature.updated', { featureId: ID2, ...ACTOR_FIELDS });
      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.deleteFeature(ID2, PLATFORM_ADMIN_USER);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.feature.deleted', { featureId: ID2, ...ACTOR_FIELDS });

      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listBillingTargets(ORG);
      clientMock.adminGet.mockResolvedValueOnce({ id: ID2 });
      await controller.getBillingTarget(ID2);
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.createBillingTarget({ type: 'CSV_TEMPLATE' }, PLATFORM_ADMIN_USER);
      clientMock.adminPatch.mockResolvedValueOnce({ id: ID2 });
      await controller.updateBillingTarget(ID2, { isActive: false }, PLATFORM_ADMIN_USER);
      clientMock.adminDelete.mockResolvedValueOnce(undefined);
      await controller.deleteBillingTarget(ID2, PLATFORM_ADMIN_USER);
      clientMock.adminPost.mockResolvedValueOnce({ preview: true });
      await controller.previewBillingTarget(ID2, { orgId: ORG });
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.submitBillingTarget(ID2, { orgId: ORG }, PLATFORM_ADMIN_USER);
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.listBillingSubmissions(ID2, ORG, 'SUCCEEDED', '20', 'cur');
      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.replayBillingSubmission(ID2, PLATFORM_ADMIN_USER);

      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/billing-submissions', {
        targetId: ID2,
        orgId: ORG,
        status: 'SUCCEEDED',
        limit: '20',
        cursor: 'cur',
      });
    });

    it('streams billing submission CSV and proxies AI settings/chat/proposals', async () => {
      const csvStream = Readable.from(['col1,col2\n']);
      clientMock.adminStream.mockResolvedValueOnce({ headers: {}, data: csvStream } as unknown as AxiosResponse<Readable>);
      const headers: Record<string, string> = {};
      const chunks: string[] = [];
      let ended!: () => void;
      const done = new Promise<void>((r) => {
        ended = r;
      });
      const resMock = {
        headersSent: false,
        destroyed: false,
        setHeader: (k: string, v: string) => {
          headers[k] = v;
        },
        removeHeader: jest.fn(),
        on: jest.fn(),
        write: (c: Buffer) => {
          chunks.push(c.toString());
          return true;
        },
        end: () => {
          ended();
        },
        once: jest.fn(),
        emit: jest.fn(),
        destroy: jest.fn(),
      } as unknown as Response;
      await controller.billingSubmissionCsv(ID2, resMock);
      await done;
      expect(headers['Content-Type']).toBe('text/csv; charset=utf-8');
      expect(headers['Content-Disposition']).toBe(`attachment; filename="billing-submission-${ID2}.csv"`);
      expect(chunks.join('')).toBe('col1,col2\n');

      clientMock.adminGet.mockResolvedValueOnce({ configured: false });
      await controller.getAiSettings();
      clientMock.adminPut.mockResolvedValueOnce({ configured: true });
      await controller.updateAiSettings({ provider: 'openai' }, PLATFORM_ADMIN_USER);
      clientMock.adminGet.mockResolvedValueOnce({ id: 'prop-1' });
      await controller.getAiProposal('prop-1');
      clientMock.adminPost.mockResolvedValueOnce({ ok: true });
      await controller.confirmAiProposal('prop-1', PLATFORM_ADMIN_USER);
      clientMock.adminDelete.mockResolvedValueOnce({ status: 'cancelled' });
      await controller.cancelAiProposal('prop-1', PLATFORM_ADMIN_USER);

      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/ai/proposals/prop-1');
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/ai/proposals/prop-1/confirm', {});
      expect(clientMock.adminDelete).toHaveBeenCalledWith('/v1/admin/ai/proposals/prop-1');

      const aiStream = Readable.from(['data: ok\n\n']);
      clientMock.adminPostStream.mockResolvedValueOnce({
        headers: { 'content-type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
        data: aiStream,
      } as unknown as AxiosResponse<Readable>);
      const aiHeaders: Record<string, string> = {};
      const aiChunks: string[] = [];
      let aiEnded!: () => void;
      const aiDone = new Promise<void>((r) => {
        aiEnded = r;
      });
      const aiRes = {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        setHeader: (k: string, v: string) => {
          aiHeaders[k] = v;
        },
        flushHeaders: jest.fn(),
        on: jest.fn(),
        once: jest.fn(),
        emit: jest.fn(),
        removeListener: jest.fn(),
        write: (c: Buffer) => {
          aiChunks.push(c.toString());
          return true;
        },
        end: () => {
          aiEnded();
        },
        destroy: jest.fn(),
      } as unknown as Response;
      await controller.aiChat({ messages: [] }, aiRes);
      await aiDone;
      expect(aiHeaders['content-type']).toBe('text/event-stream');
      expect(aiHeaders['x-vercel-ai-ui-message-stream']).toBe('v1');
      expect(aiChunks.join('')).toBe('data: ok\n\n');
      expect(aiRes.removeListener).toHaveBeenCalledWith('close', expect.any(Function));
      expect(aiRes.removeListener).toHaveBeenCalledWith('finish', expect.any(Function));
    });

    it('rejects private/non-https outbound URLs on HTTP_MAPPED billing targets and AI baseUrl', async () => {
      await expect(controller.createBillingTarget({ orgId: ORG, name: 'Bad', type: 'HTTP_MAPPED', config: { type: 'HTTP_MAPPED', url: 'http://127.0.0.1/hook' } }, PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      await expect(controller.updateBillingTarget(ID2, { config: { type: 'HTTP_MAPPED', url: 'https://169.254.169.254/latest' } }, PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      await expect(controller.updateAiSettings({ baseUrl: 'http://localhost:11434/v1' }, PLATFORM_ADMIN_USER)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminPost).not.toHaveBeenCalled();
      expect(clientMock.adminPatch).not.toHaveBeenCalled();
      expect(clientMock.adminPut).not.toHaveBeenCalled();

      clientMock.adminPost.mockResolvedValueOnce({ id: ID2 });
      await controller.recordMeterEvent({ orgId: ORG, meterSlug: 'jobs', quantity: '1' }, PLATFORM_ADMIN_USER);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.meter_event.recorded', {
        eventId: ID2,
        orgId: ORG,
        ...ACTOR_FIELDS,
      });
    });

    it('proxies catalog discount CRUD and org discount lifecycle endpoints', async () => {
      clientMock.adminGet.mockResolvedValue({ items: [], nextCursor: null });
      clientMock.adminPost.mockResolvedValue({ id: ID2 });
      clientMock.adminPatch.mockResolvedValue({ id: ID2 });
      clientMock.adminDelete.mockResolvedValue(undefined);

      await controller.listDiscounts('true');
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/admin/discounts', { isActive: 'true' });
      await controller.getDiscount(ID2);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/discounts/${ID2}`);
      await controller.createDiscount({ code: 'P20', name: 'P20' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/discounts', { code: 'P20', name: 'P20' });
      await controller.updateDiscount(ID2, { isActive: false }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/discounts/${ID2}`, { isActive: false });
      await controller.deleteDiscount(ID2, PLATFORM_ADMIN_USER);
      expect(clientMock.adminDelete).toHaveBeenCalledWith(`/v1/admin/discounts/${ID2}`);

      await controller.listOrgDiscounts(ORG, 'ACTIVE');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/discounts`, { status: 'ACTIVE' });
      await controller.assignOrgDiscount(ORG, { templateCode: 'P20' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/discounts`, { templateCode: 'P20' });
      await controller.updateOrgDiscount(ORG, ID2, { status: 'PAUSED' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/discounts/${ID2}`, { status: 'PAUSED' });
      await controller.revokeOrgDiscount(ORG, ID2, { reason: 'bye' }, PLATFORM_ADMIN_USER);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/discounts/${ID2}/revoke`, { reason: 'bye' });
      await controller.previewOrgDiscounts(ORG, { from: '2026-12-01T00:00:00Z', to: '2027-01-01T00:00:00Z' });
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/discounts/preview`, {
        from: '2026-12-01T00:00:00Z',
        to: '2027-01-01T00:00:00Z',
      });
      await controller.listOrgDiscountApplications(ORG);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/discount-applications`);
    });
  });
});
