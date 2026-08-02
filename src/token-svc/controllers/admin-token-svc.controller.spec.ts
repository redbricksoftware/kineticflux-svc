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
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { AdminTokenSvcController } from './admin-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { ModelPriceRowDTO, PublicLlmDTO, PublicModelDTO, PublicModelPriceDTO } from '../dto/index.js';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { TierCreditRateDTO, PublishTierRateResponseDTO } from '@kineticflux/shared-dto/credit/tierCreditRate.dto';
import type { MarginReadoutDTO } from '@kineticflux/shared-dto/credit/marginReadout.dto';
import type { CreditReconciliationRowDTO } from '@kineticflux/shared-dto/credit/creditReconciliation.dto';
import { PlanKeyENUM } from '@kineticflux/shared-dto/enums/planKey.enum';
import type { SetEnterpriseTermsDTO } from '@kineticflux/shared-dto/billing/enterpriseTerms.dto';
import type { MintPromoCodeDTO } from '@kineticflux/shared-dto/billing/promoCode.dto';

describe('AdminTokenSvcController — catalog routes', () => {
  let controller: AdminTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet' | 'adminPost' | 'adminPut' | 'adminDelete' | 'adminPatch' | 'adminStream'>>;
  const eventsMock = { emit: jest.fn() };

  beforeEach(async () => {
    clientMock = {
      adminGet: jest.fn(),
      adminPost: jest.fn(),
      adminPut: jest.fn(),
      adminDelete: jest.fn(),
      adminPatch: jest.fn(),
      adminStream: jest.fn(),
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

  // ─── Task 17b: POST admin/token-svc/credit/peg ─────────────────────────────

  describe('POST credit/peg', () => {
    it('forwards the body untouched and returns the created peg row', async () => {
      const body = { creditValueMicroCents: '990000', effectiveFrom: '2026-07-01T00:00:00.000Z', createdBy: 'ops' };
      const row = { id: 'peg-1', creditValueMicroCents: '990000', effectiveFrom: '2026-07-01T00:00:00.000Z', createdBy: 'ops', createdAt: '2026-07-06T00:00:00.000Z' };
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.setCreditPeg(body);

      expect(result).toBe(row);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/peg', body);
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

    it('forwards the full body (no field-level split — PLATFORM_ADMIN may set everything) and emits token_svc.credit_policy.updated', async () => {
      const body = { billingMode: 'POSTPAID', overageCapCredits: '500', thresholdPercents: [50, 80] };
      const row = { orgId: ORG, billingMode: 'POSTPAID', billingPeriod: 'MONTHLY', allotmentCredits: '1000', overageCapCredits: '500', rolloverPercent: 0, thresholdPercents: [50, 80], negotiatedOverageRateMicroCents: null };
      clientMock.adminPatch.mockResolvedValueOnce(row);

      const result = await controller.updateCreditPolicy(ORG, body as never);

      expect(result).toBe(row);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_policy.updated', { orgId: ORG });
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
    const row = { id: 'grant-1', orgId: ORG, source: 'ADJUSTMENT', amountCredits: '500', grantedAt: '2026-08-02T00:00:00.000Z', expiresAt: null, periodKey: null, metadata: { kind: 'OPS_ADJUSTMENT', actorUserId: ADMIN.sub, reason: 'seed' }, idempotencyKey: 'ops-grant:1', createdAt: '2026-08-02T00:00:00.000Z' };

    it('threads the acting admin userId (never caller-supplied) into the forwarded body and emits token_svc.credit_grant.created', async () => {
      clientMock.adminPost.mockResolvedValueOnce(row);

      const result = await controller.issueCreditGrant(ORG, body as never, ADMIN);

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

      const result = await controller.createTierRate(body);

      expect(result).toBe(draftRate);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/tier-rates', body);
    });

    it('is decorated with FLUX_PRICING_CONFIGURE permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.createTierRate);
      expect(perms).toEqual([PermissionENUM.FLUX_PRICING_CONFIGURE]);
    });
  });

  // ─── Task 17b: POST admin/token-svc/credit/tier-rates/:id/publish ──────────

  describe('POST credit/tier-rates/:id/publish', () => {
    it('forwards the body untouched and returns { rate, marginReadout }', async () => {
      const body = { publishedBy: 'ops@kineticflux.com' };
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
      clientMock.adminPost.mockResolvedValueOnce(response);

      const result = await controller.publishTierRate('rate-1', body);

      expect(result).toBe(response);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/credit/tier-rates/rate-1/publish', body);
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
    it('proxies the body to /v1/admin/billing/plans/:key and emits an event', async () => {
      const updated = { key: PlanKeyENUM.TEAM, active: false };
      clientMock.adminPatch.mockResolvedValueOnce(updated);

      const result = await controller.updateBillingPlan(PlanKeyENUM.TEAM, { active: false });

      expect(result).toBe(updated);
      expect(clientMock.adminPatch).toHaveBeenCalledWith('/v1/admin/billing/plans/TEAM', { active: false });
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.billing_plan.updated', { key: PlanKeyENUM.TEAM });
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

    it('proxies the body to /v1/admin/billing/organizations/:orgId/enterprise-terms and emits an event', async () => {
      const updated = { ...body };
      clientMock.adminPut.mockResolvedValueOnce(updated);

      const result = await controller.setEnterpriseTerms(orgId, body);

      expect(result).toBe(updated);
      expect(clientMock.adminPut).toHaveBeenCalledWith(`/v1/admin/billing/organizations/${orgId}/enterprise-terms`, body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.enterprise_terms.updated', { orgId });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.setEnterpriseTerms);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });

  describe('POST billing/promo-codes', () => {
    it('proxies the body to /v1/admin/billing/promo-codes and emits an event carrying the code', async () => {
      const body: MintPromoCodeDTO = { percentOff: 20, code: 'LAUNCH20' };
      const created = { id: 'promo_1', code: 'LAUNCH20', couponId: 'coupon_1', active: true };
      clientMock.adminPost.mockResolvedValueOnce(created);

      const result = await controller.mintPromoCode(body);

      expect(result).toBe(created);
      expect(clientMock.adminPost).toHaveBeenCalledWith('/v1/admin/billing/promo-codes', body);
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.promo_code.minted', { code: 'LAUNCH20' });
    });

    it('is decorated with PLATFORM_ADMIN permission', () => {
      const reflector = new Reflector();
      const proto = AdminTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.mintPromoCode);
      expect(perms).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    });
  });
});
