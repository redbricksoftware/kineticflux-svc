import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentRateLimitDTO } from '@kineticflux/shared-dto/dist/rateLimits/CurrentRateLimitDTO';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { RateLimitsController } from './rateLimits.controller';
import { RateLimitsService } from '../services/rateLimits.service';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function buildDto(overrides: Partial<CurrentRateLimitDTO> = {}): CurrentRateLimitDTO {
  const dto = new CurrentRateLimitDTO();
  dto.vendor = 'adp';
  dto.limitName = 'core';
  dto.windowSeconds = 60;
  dto.maxRequests = 60;
  dto.current = 10;
  dto.utilizationPct = 16;
  dto.alertThresholdPct = 80;
  dto.observedAt = new Date().toISOString();
  return Object.assign(dto, overrides);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RateLimitsController', () => {
  let controller: RateLimitsController;
  let service: jest.Mocked<RateLimitsService>;

  beforeEach(async () => {
    const mockService = {
      listForOrg: jest.fn(),
    };

    const module = await Test.createTestingModule({
      controllers: [RateLimitsController],
      providers: [{ provide: RateLimitsService, useValue: mockService }],
    }).compile();

    controller = module.get(RateLimitsController);
    service = module.get(RateLimitsService);
  });

  describe('GET /organizations/:orgId/rate-limits', () => {
    it('returns 200 with the service result', async () => {
      const dtos = [buildDto()];
      service.listForOrg.mockResolvedValue(dtos);

      const result = await controller.listForOrg(ORG_ID);

      expect(result).toBe(dtos);
    });

    it('calls service.listForOrg with the orgId from the URL param', async () => {
      service.listForOrg.mockResolvedValue([]);
      await controller.listForOrg(ORG_ID);
      expect(service.listForOrg).toHaveBeenCalledWith(ORG_ID);
    });

    it('propagates service errors', async () => {
      service.listForOrg.mockRejectedValue(new Error('db error'));
      await expect(controller.listForOrg(ORG_ID)).rejects.toThrow('db error');
    });
  });

  describe('Permission metadata', () => {
    it('declares @RequirePermissions(FLOW_READ) on listForOrg', () => {
      const reflector = new Reflector();
      const handler = controller.listForOrg;
      // Retrieve the SetMetadata value applied by @RequirePermissions.
      const perms = Reflect.getMetadata(PERMISSIONS_KEY, handler);
      expect(perms).toContain(PermissionENUM.FLOW_READ);
    });
  });
});
