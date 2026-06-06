/**
 * Unit tests for OrgTokenSvcController.
 *
 * Strategy: mock TokenSvcClientService, OrgKeyResolverService, and
 * TokenSvcProvisioningService; bypass guards; call controller methods directly.
 * Permission-gating for PUT budget-config is verified via Reflect.getMetadata
 * (the same pattern used in eval-svc-proxy.controller.spec.ts), since
 * PermissionsRESTGuard is overridden to allow-all in the test module.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { UsageBreakdownDimensionENUM } from '@kineticflux/shared-dto/enums/usageBreakdownDimension.enum';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import type { UpdateOrgBudgetConfigDTO } from '../dto/index.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { OrgTokenSvcController } from './org-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { OrgKeyResolverService } from '../services/org-key-resolver.service.js';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service.js';
import { TopFlowsEnrichmentService } from '../services/topFlowsEnrichment.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('OrgTokenSvcController', () => {
  let controller: OrgTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet' | 'adminPost' | 'adminPut'>>;
  let resolverMock: jest.Mocked<Pick<OrgKeyResolverService, 'verifyOrgKnown'>>;
  let provisioningMock: jest.Mocked<Pick<TokenSvcProvisioningService, 'provisionByOrgId'>>;
  const enrichmentMock = { enrich: jest.fn() };

  beforeEach(async () => {
    clientMock = {
      adminGet: jest.fn(),
      adminPost: jest.fn(),
      adminPut: jest.fn(),
    };
    resolverMock = { verifyOrgKnown: jest.fn().mockResolvedValue(true) };
    provisioningMock = { provisionByOrgId: jest.fn() };
    enrichmentMock.enrich.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgTokenSvcController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: OrgKeyResolverService, useValue: resolverMock },
        { provide: TokenSvcProvisioningService, useValue: provisioningMock },
        { provide: TopFlowsEnrichmentService, useValue: enrichmentMock },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(OrgTokenSvcController);
  });

  // ─── GET budget-config ──────────────────────────────────────────────────────

  describe('GET budget-config', () => {
    it('returns the upstream OrgBudgetConfig when caller has FLOW_READ', async () => {
      const config = {
        dailyCutoffCents: '1000',
        weeklyCutoffCents: null,
        monthlyCutoffCents: '100000',
        yearlyCutoffCents: '1000000',
      };
      clientMock.adminGet.mockResolvedValueOnce(config);

      const result = await controller.getBudgetConfig(ORG);

      expect(result).toBe(config);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/budget-config`);
    });

    it('propagates upstream errors (e.g. 404) to the caller', async () => {
      const err = Object.assign(new Error('Not Found'), { response: { status: 404 } });
      clientMock.adminGet.mockRejectedValueOnce(err);

      await expect(controller.getBudgetConfig(ORG)).rejects.toThrow(err);
    });

    it('is decorated with FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getBudgetConfig);
      expect(perms).toEqual([PermissionENUM.FLOW_READ]);
    });
  });

  // ─── PUT budget-config ──────────────────────────────────────────────────────

  describe('PUT budget-config', () => {
    it('forwards body and returns updated config', async () => {
      const body: UpdateOrgBudgetConfigDTO = { yearlyWarningCents: '900000', yearlyCutoffCents: '1000000', dailyCutoffCents: '500', monthlyCutoffCents: '50000' };
      const updated = {
        dailyCutoffCents: '500',
        weeklyCutoffCents: null,
        monthlyCutoffCents: '50000',
        yearlyCutoffCents: null,
      };
      clientMock.adminPut.mockResolvedValueOnce(updated);

      const result = await controller.updateBudgetConfig(ORG, body);

      expect(result).toBe(updated);
      expect(clientMock.adminPut).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/budget-config`, body);
    });

    it('is decorated with ORG_BUDGET_MANAGE permission (required for 403 enforcement)', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.updateBudgetConfig);
      expect(perms).toEqual([PermissionENUM.ORG_BUDGET_MANAGE]);
    });
  });

  // ─── assertOrgKnown lazy-provision ─────────────────────────────────────────

  describe('assertOrgKnown', () => {
    it('throws ForbiddenException when org is not known and provision fails', async () => {
      resolverMock.verifyOrgKnown.mockResolvedValue(false);
      provisioningMock.provisionByOrgId.mockResolvedValue('org_not_found');

      await expect(controller.getBudgetConfig(ORG)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── forecasting endpoints ──────────────────────────────────────────────────

  describe('GET usage/rollups', () => {
    it('forwards from/to as params to the correct upstream path', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01' });
      await controller.getRollups(ORG, '2026-05-01', '2026-06-01');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/rollups`, { from: '2026-05-01', to: '2026-06-01' });
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getRollups(ORG, '2026-05-01', '2026-06-01');
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('throws BadRequestException when from is not an ISO date — does not proxy', async () => {
      await expect(controller.getRollups(ORG, 'not-a-date', '2026-06-01')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when to is not an ISO date — does not proxy', async () => {
      await expect(controller.getRollups(ORG, '2026-05-01', 'bad')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });
  });

  describe('GET usage/breakdown', () => {
    it('accepts alias "flow" and maps it to FLOW_RUN_ID before proxying (BY_ALIAS live)', async () => {
      // BLOCKER fix: ParseEnumPipe removed so 'flow' is not rejected before the handler.
      // BY_ALIAS maps 'flow' → FLOW_RUN_ID, then post-alias enum validation accepts it.
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', by: 'flow_run_id' });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', 'flow');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/breakdown`, expect.objectContaining({ by: UsageBreakdownDimensionENUM.FLOW_RUN_ID }));
    });

    it('accepts a raw enum value without an alias', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/breakdown`, expect.objectContaining({ by: UsageBreakdownDimensionENUM.FLOW_RUN_ID }));
    });

    it('throws BadRequestException for a truly-invalid "by" value — does not proxy', async () => {
      await expect(controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', 'not_a_valid_dimension')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('throws BadRequestException for invalid ISO dates — does not proxy', async () => {
      await expect(controller.getBreakdown(ORG, 'bad-date', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });
  });

  describe('GET usage/top-flows', () => {
    it('over-fetches 20 then delegates to enrichment with topN=5 default', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 20 });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 5 });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', undefined);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/top-flow-runs`, expect.objectContaining({ limit: 20 }));
      expect(enrichmentMock.enrich).toHaveBeenCalledWith(ORG, expect.objectContaining({ limit: 20 }), 5);
    });

    it('clamps user-supplied limit to [1, 50]', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 20 });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 50 });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', '999');
      expect(enrichmentMock.enrich).toHaveBeenCalledWith(ORG, expect.anything(), 50);
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [] });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', undefined);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('throws BadRequestException for invalid from date — does not proxy', async () => {
      await expect(controller.getTopFlows(ORG, 'bad', '2026-06-01', undefined)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });
  });

  // ─── GET usage (SEV-L: ISO-date validation) ─────────────────────────────────

  describe('GET usage — ISO-date validation', () => {
    it('passes through when no date params are given', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG);
      expect(clientMock.adminGet).toHaveBeenCalledWith(expect.stringContaining(`/usage`), expect.anything());
    });

    it('throws BadRequestException when from is not an ISO date — does not proxy', async () => {
      await expect(controller.usage(ORG, 'not-a-date')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when to is not an ISO date — does not proxy', async () => {
      await expect(controller.usage(ORG, undefined, 'bad-to')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('passes valid ISO dates through to adminGet', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG, '2026-01-01', '2026-06-01');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage`, expect.objectContaining({ from: '2026-01-01', to: '2026-06-01' }));
    });

    it('accepts a fully-qualified ISO-8601 datetime and forwards it unchanged (ADMIN-EMBED-1)', async () => {
      // The token-svc-ui OrgUsageHistory embed sends periodBounds .toISOString()
      // (month bounds). The downstream token-svc REQUIRES fully-qualified ISO-8601
      // (validateDateRange / new Date) to avoid UTC skew — so the proxy must accept
      // datetimes, not just YYYY-MM-DD. Previously this 400'd on every mount.
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG, '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage`, expect.objectContaining({ from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' }));
    });

    it('still rejects a datetime missing its timezone designator — does not proxy', async () => {
      // No trailing Z/offset → not fully-qualified → rejected (matches the downstream's
      // "always pass Z or ±HH:MM" requirement; OrgUsageHistory always sends Z).
      await expect(controller.usage(ORG, '2026-06-01T00:00:00.000')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });
  });
});
