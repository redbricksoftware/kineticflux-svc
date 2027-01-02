/**
 * Unit tests for OrgTokenSvcController's Flux D Task 9 credit-policy surface:
 * GET credit/policy (FLOW_READ) and the RBAC-split PATCH credit/policy
 * (thresholdPercents → ORG_BUDGET_MANAGE; billing-terms fields → PLATFORM_ADMIN).
 *
 * Strategy: mirrors org-token-svc.controller.spec.ts — mock TokenSvcClientService,
 * OrgKeyResolverService, TokenSvcProvisioningService, KFEventEmitterV2; bypass
 * guards; call controller methods directly (including @CurrentUser(), passed as
 * a plain arg — PermissionsRESTGuard is overridden to allow-all, so the base
 * @RequirePermissions gate is verified separately via Reflect.getMetadata).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditBillingPeriodENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditPolicyDTO, UpdateCreditPolicyDTO } from '@redbricksoftware/token-svc-sdk/types';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { OrgTokenSvcController } from './org-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { OrgKeyResolverService } from '../services/org-key-resolver.service.js';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service.js';
import { TopFlowsEnrichmentService } from '../services/topFlowsEnrichment.service.js';
import { CreditEstimateService } from '../services/credit-estimate.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function orgBudgetManageUser(orgId: string): RequestUser {
  return { sub: 'org-admin-1', username: 'org-admin', tokenVersion: 1, userPermissions: [{ organizationId: orgId, permissions: [PermissionENUM.ORG_BUDGET_MANAGE] }], mustChangePassword: false };
}

function platformAdminUser(): RequestUser {
  return { sub: 'platform-admin-1', username: 'platform-admin', tokenVersion: 1, userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }], mustChangePassword: false };
}

function policyFixture(overrides: Partial<CreditPolicyDTO> = {}): CreditPolicyDTO {
  return {
    orgId: ORG,
    billingMode: BillingModeENUM.PREPAID,
    billingPeriod: CreditBillingPeriodENUM.MONTHLY,
    allotmentCredits: '1000',
    overageCapCredits: null,
    rolloverPercent: 0,
    thresholdPercents: [50, 80],
    negotiatedOverageRateMicroCents: null,
    ...overrides,
  };
}

describe('OrgTokenSvcController — credit policy (Flux D Task 9)', () => {
  let controller: OrgTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'assertEnabled' | 'adminGet' | 'adminPatch'>>;
  let resolverMock: jest.Mocked<Pick<OrgKeyResolverService, 'verifyOrgKnown'>>;
  const eventsMock = { emit: jest.fn() };
  const creditEstimateMock = { estimate: jest.fn() };

  beforeEach(async () => {
    clientMock = { assertEnabled: jest.fn(), adminGet: jest.fn(), adminPatch: jest.fn() };
    resolverMock = { verifyOrgKnown: jest.fn().mockResolvedValue(true) };
    eventsMock.emit.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgTokenSvcController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: OrgKeyResolverService, useValue: resolverMock },
        { provide: TokenSvcProvisioningService, useValue: { provisionByOrgId: jest.fn() } },
        { provide: TopFlowsEnrichmentService, useValue: { enrich: jest.fn() } },
        { provide: KFEventEmitterV2, useValue: eventsMock },
        { provide: CreditEstimateService, useValue: creditEstimateMock },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(OrgTokenSvcController);
  });

  // ─── GET credit/policy ──────────────────────────────────────────────────────

  describe('GET credit/policy', () => {
    it('proxies to the admin-keyed token-svc credit policy endpoint', async () => {
      const policy = policyFixture();
      clientMock.adminGet.mockResolvedValueOnce(policy);

      const result = await controller.creditPolicy(ORG);

      expect(result).toBe(policy);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`);
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce(policyFixture());
      await controller.creditPolicy(ORG);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.creditPolicy);
      expect(perms).toEqual([PermissionENUM.FLOW_READ]);
    });
  });

  // ─── POST credit/estimate (FLUX-UX-1 C3 / T7d) ─────────────────────────────

  describe('POST credit/estimate', () => {
    const body = { llm: 'anthropic', model: 'claude-opus-4-7', estimate: { inputTokens: '1000', outputTokens: '100' } };

    it('delegates to CreditEstimateService and returns its answer verbatim', async () => {
      const estimate = { modelKnown: true, estimatedCreditsMicro: '450000' };
      creditEstimateMock.estimate.mockResolvedValueOnce(estimate);

      await expect(controller.creditEstimateFor(ORG, body)).resolves.toBe(estimate);
      expect(creditEstimateMock.estimate).toHaveBeenCalledWith(body);
    });

    it('calls assertOrgKnown before pricing', async () => {
      creditEstimateMock.estimate.mockResolvedValueOnce({ modelKnown: true, estimatedCreditsMicro: '1' });
      await controller.creditEstimateFor(ORG, body);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    /**
     * The retired `POST budget/check` this replaces was FLOW_READ. Pricing a
     * hypothetical call reads no org balance, so anything stricter (notably
     * PLATFORM_ADMIN) would put the canvas Cost tab out of reach of the org
     * members it exists for — the exact failure mode FLUX-UX-3 documents.
     */
    it('is decorated with FLOW_READ — same gate as the cents route it replaces', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.creditEstimateFor);
      expect(perms).toEqual([PermissionENUM.FLOW_READ]);
      expect(perms).not.toContain(PermissionENUM.PLATFORM_ADMIN);
    });

    it('passes a null estimate straight through rather than coercing it to a number', async () => {
      creditEstimateMock.estimate.mockResolvedValueOnce({ modelKnown: false, estimatedCreditsMicro: null });
      await expect(controller.creditEstimateFor(ORG, body)).resolves.toEqual({ modelKnown: false, estimatedCreditsMicro: null });
    });
  });

  // ─── PATCH credit/policy — RBAC split ───────────────────────────────────────

  describe('PATCH credit/policy', () => {
    it('is decorated to accept EITHER ORG_BUDGET_MANAGE or PLATFORM_ADMIN as the base gate', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.updateCreditPolicy);
      expect(perms).toEqual([PermissionENUM.ORG_BUDGET_MANAGE, PermissionENUM.PLATFORM_ADMIN]);
    });

    it('an ORG_BUDGET_MANAGE caller patching ONLY thresholdPercents succeeds (200) and proxies the merge', async () => {
      const body: UpdateCreditPolicyDTO = { thresholdPercents: [60, 90] };
      const updated = policyFixture({ thresholdPercents: [60, 90] });
      clientMock.adminPatch.mockResolvedValueOnce(updated);

      const result = await controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), body, orgBudgetManageUser(ORG));

      expect(result).toBe(updated);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`, body);
    });

    it('an ORG_BUDGET_MANAGE caller patching billingMode (a platform-only field) is rejected with 403 and never proxies', async () => {
      const body: UpdateCreditPolicyDTO = { billingMode: BillingModeENUM.POSTPAID };

      await expect(controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), body, orgBudgetManageUser(ORG))).rejects.toBeInstanceOf(ForbiddenException);
      expect(clientMock.adminPatch).not.toHaveBeenCalled();
    });

    it.each(['billingMode', 'billingPeriod', 'allotmentCredits', 'overageCapCredits', 'rolloverPercent', 'negotiatedOverageRateMicroCents'] as const)(
      'rejects a body carrying the platform-only field "%s" from a non-PLATFORM_ADMIN caller',
      async (field) => {
        const body = { [field]: null } as UpdateCreditPolicyDTO;
        await expect(controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), body, orgBudgetManageUser(ORG))).rejects.toBeInstanceOf(ForbiddenException);
        expect(clientMock.adminPatch).not.toHaveBeenCalled();
      },
    );

    it('during impersonation a platform administrator has the rights of the target only (svc-1003-02)', async () => {
      await expect(controller.updateCreditPolicy(ORG, platformAdminUser(), { overageCapCredits: '500' }, orgBudgetManageUser(ORG))).rejects.toBeInstanceOf(ForbiddenException);
      expect(clientMock.adminPatch).not.toHaveBeenCalled();
    });

    it('a platform-level PLATFORM_ADMIN caller patching billing-terms fields succeeds (200) and proxies the merge', async () => {
      const body: UpdateCreditPolicyDTO = { billingMode: BillingModeENUM.POSTPAID, overageCapCredits: '500' };
      const updated = policyFixture({ billingMode: BillingModeENUM.POSTPAID, overageCapCredits: '500' });
      clientMock.adminPatch.mockResolvedValueOnce(updated);

      const result = await controller.updateCreditPolicy(ORG, platformAdminUser(), body, platformAdminUser());

      expect(result).toBe(updated);
      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`, body);
    });

    it('an org-scoped (non-platform-level) PLATFORM_ADMIN entry does NOT satisfy the platform-field gate (must be organizationId=null)', async () => {
      // RBAC model: PLATFORM_ADMIN is always granted platform-wide (organizationId
      // null) — an entry that carries PLATFORM_ADMIN scoped to a specific org would
      // be a malformed/forged claim, and must not be honored as platform authority.
      const forgedUser: RequestUser = { sub: 'forged', username: 'forged', tokenVersion: 1, userPermissions: [{ organizationId: ORG, permissions: [PermissionENUM.PLATFORM_ADMIN] }], mustChangePassword: false };
      const body: UpdateCreditPolicyDTO = { billingMode: BillingModeENUM.POSTPAID };

      await expect(controller.updateCreditPolicy(ORG, forgedUser, body, forgedUser)).rejects.toBeInstanceOf(ForbiddenException);
      expect(clientMock.adminPatch).not.toHaveBeenCalled();
    });

    it('a body with no fields at all touches nothing platform-only and proxies through for an ORG_BUDGET_MANAGE caller', async () => {
      const body: UpdateCreditPolicyDTO = {};
      clientMock.adminPatch.mockResolvedValueOnce(policyFixture());

      await controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), body, orgBudgetManageUser(ORG));

      expect(clientMock.adminPatch).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/credit/policy`, body);
    });

    it('calls assertOrgKnown before proxying (threshold-only path)', async () => {
      clientMock.adminPatch.mockResolvedValueOnce(policyFixture());
      await controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), { thresholdPercents: [70] }, orgBudgetManageUser(ORG));
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('does NOT call assertOrgKnown when the RBAC check rejects first (fail fast, no token-svc round-trip)', async () => {
      await expect(controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), { billingMode: BillingModeENUM.POSTPAID }, orgBudgetManageUser(ORG))).rejects.toBeInstanceOf(ForbiddenException);
      expect(resolverMock.verifyOrgKnown).not.toHaveBeenCalled();
    });

    it('emits token_svc.credit_policy.updated with platformFieldsTouched=true on a billing-terms write', async () => {
      clientMock.adminPatch.mockResolvedValueOnce(policyFixture());
      await controller.updateCreditPolicy(ORG, platformAdminUser(), { billingMode: BillingModeENUM.POSTPAID }, platformAdminUser());
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_policy.updated', { orgId: ORG, platformFieldsTouched: true, actorUserId: 'platform-admin-1', actorRole: 'PLATFORM_ADMIN' });
    });

    it('emits token_svc.credit_policy.updated with platformFieldsTouched=false on a thresholdPercents-only write', async () => {
      clientMock.adminPatch.mockResolvedValueOnce(policyFixture());
      await controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), { thresholdPercents: [60] }, orgBudgetManageUser(ORG));
      expect(eventsMock.emit).toHaveBeenCalledWith('token_svc.credit_policy.updated', { orgId: ORG, platformFieldsTouched: false, actorUserId: 'org-admin-1' });
    });

    it('does NOT emit an event when the RBAC check rejects (no mutation occurred)', async () => {
      await expect(controller.updateCreditPolicy(ORG, orgBudgetManageUser(ORG), { billingMode: BillingModeENUM.POSTPAID }, orgBudgetManageUser(ORG))).rejects.toBeInstanceOf(ForbiddenException);
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });
  });
});
