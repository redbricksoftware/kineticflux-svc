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
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { OrgTokenSvcController } from './org-token-svc.controller';
import { TokenSvcClientService } from '../services/token-svc-client.service';
import { OrgKeyResolverService } from '../services/org-key-resolver.service';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = { sub: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' } as any;

describe('OrgTokenSvcController', () => {
  let controller: OrgTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'adminGet' | 'adminPost' | 'adminPut'>>;
  let resolverMock: jest.Mocked<Pick<OrgKeyResolverService, 'verifyOrgKnown'>>;
  let provisioningMock: jest.Mocked<Pick<TokenSvcProvisioningService, 'provisionByOrgId'>>;

  beforeEach(async () => {
    clientMock = {
      adminGet: jest.fn(),
      adminPost: jest.fn(),
      adminPut: jest.fn(),
    };
    resolverMock = { verifyOrgKnown: jest.fn().mockResolvedValue(true) };
    provisioningMock = { provisionByOrgId: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgTokenSvcController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: OrgKeyResolverService, useValue: resolverMock },
        { provide: TokenSvcProvisioningService, useValue: provisioningMock },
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
      clientMock.adminGet.mockResolvedValueOnce(config as any);

      const result = await controller.getBudgetConfig(ORG, USER);

      expect(result).toBe(config);
      expect(clientMock.adminGet).toHaveBeenCalledWith(
        `/v1/admin/organizations/${ORG}/budget-config`,
      );
    });

    it('propagates upstream errors (e.g. 404) to the caller', async () => {
      const err = Object.assign(new Error('Not Found'), { response: { status: 404 } });
      clientMock.adminGet.mockRejectedValueOnce(err);

      await expect(controller.getBudgetConfig(ORG, USER)).rejects.toThrow(err);
    });

    it('is decorated with FLOW_READ permission', () => {
      const reflector = new Reflector();
      const perms = reflector.get<PermissionENUM[]>(
        PERMISSIONS_KEY,
        OrgTokenSvcController.prototype.getBudgetConfig,
      );
      expect(perms).toContain(PermissionENUM.FLOW_READ);
    });
  });

  // ─── PUT budget-config ──────────────────────────────────────────────────────

  describe('PUT budget-config', () => {
    it('forwards body and returns updated config', async () => {
      const body = { dailyCutoffCents: '500', monthlyCutoffCents: '50000' } as any;
      const updated = {
        dailyCutoffCents: '500',
        weeklyCutoffCents: null,
        monthlyCutoffCents: '50000',
        yearlyCutoffCents: null,
      };
      clientMock.adminPut.mockResolvedValueOnce(updated as any);

      const result = await controller.updateBudgetConfig(ORG, body, USER);

      expect(result).toBe(updated);
      expect(clientMock.adminPut).toHaveBeenCalledWith(
        `/v1/admin/organizations/${ORG}/budget-config`,
        body,
      );
    });

    it('is decorated with ORG_BUDGET_MANAGE permission (required for 403 enforcement)', () => {
      const reflector = new Reflector();
      const perms = reflector.get<PermissionENUM[]>(
        PERMISSIONS_KEY,
        OrgTokenSvcController.prototype.updateBudgetConfig,
      );
      expect(perms).toContain(PermissionENUM.ORG_BUDGET_MANAGE);
    });
  });

  // ─── assertOrgKnown lazy-provision ─────────────────────────────────────────

  describe('assertOrgKnown', () => {
    it('throws ForbiddenException when org is not known and provision fails', async () => {
      resolverMock.verifyOrgKnown.mockResolvedValue(false);
      provisioningMock.provisionByOrgId.mockResolvedValue('org_not_found');

      await expect(controller.getBudgetConfig(ORG, USER)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
