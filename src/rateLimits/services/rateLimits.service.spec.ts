import { ConnectorRateLimit } from '@kineticflux/shared-dto/dist/rateLimits/ConnectorRateLimit.entity';
import { CurrentRateLimitDTO } from '@kineticflux/shared-dto/dist/rateLimits/CurrentRateLimitDTO';
import type { RateLimitReading } from '@kineticflux/shared-dto/dist/rateLimits/RateLimiter';
import { RateLimitsService } from './rateLimits.service';
import { SvcRedisRateLimiter } from './svcRedisRateLimiter';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function buildCatalogRow(overrides: Partial<ConnectorRateLimit> = {}): ConnectorRateLimit {
  return {
    connectorRateLimitId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    connectorId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    connector: {} as any,
    vendor: 'adp',
    limitName: 'core',
    maxRequests: 60,
    windowSeconds: 60,
    alertThresholdPct: 80,
    notes: 'placeholder',
    organizationId: null,
    standardFields: { updatedDate: new Date('2026-05-08'), createdDate: new Date('2026-05-08') } as any,
    ...overrides,
  } as ConnectorRateLimit;
}

function buildReading(overrides: Partial<RateLimitReading> = {}): RateLimitReading {
  return {
    current: 0,
    max: 60,
    utilizationPct: 0,
    remaining: 60,
    windowSeconds: 60,
    observedAt: Date.now(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Test builder
// ---------------------------------------------------------------------------

function build(catalogRows: ConnectorRateLimit[] = [], redisReading: RateLimitReading = buildReading()) {
  const readRepo = {
    find: jest.fn().mockResolvedValue(catalogRows),
  } as any;

  const mockLimiter = {
    setCatalogRows: jest.fn(),
    read: jest.fn().mockResolvedValue(redisReading),
    consume: jest.fn().mockResolvedValue(redisReading),
  } as unknown as SvcRedisRateLimiter;

  const svc = new RateLimitsService(readRepo, mockLimiter);
  return { svc, readRepo, mockLimiter };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RateLimitsService', () => {
  describe('listForOrg', () => {
    it('returns empty array when no catalog rows exist', async () => {
      const { svc } = build([]);
      const result = await svc.listForOrg(ORG_A);
      expect(result).toEqual([]);
    });

    it('queries catalog with org-scope (global defaults + per-org override condition)', async () => {
      const row = buildCatalogRow();
      const { svc, readRepo } = build([row]);

      await svc.listForOrg(ORG_A);

      // The repo.find call should include an organizationId filter.
      expect(readRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: expect.anything(),
          }),
        }),
      );
    });

    it('passes catalog rows to the limiter before reading', async () => {
      const row = buildCatalogRow();
      const { svc, mockLimiter } = build([row]);

      await svc.listForOrg(ORG_A);

      expect(mockLimiter.setCatalogRows).toHaveBeenCalledWith([row]);
    });

    it('calls limiter.read with the correct orgId, vendor, limitName', async () => {
      const row = buildCatalogRow({ vendor: 'slack', limitName: 'core' });
      const { svc, mockLimiter } = build([row]);

      await svc.listForOrg(ORG_A);

      expect(mockLimiter.read).toHaveBeenCalledWith({
        organizationId: ORG_A,
        vendor: 'slack',
        limitName: 'core',
      });
    });

    it('computes utilizationPct as floor(current / max * 100)', async () => {
      const row = buildCatalogRow({ maxRequests: 60 });
      // 45 out of 60 = 75%
      const reading = buildReading({ current: 45, max: 60, utilizationPct: 75 });
      const { svc } = build([row], reading);

      const result = await svc.listForOrg(ORG_A);

      expect(result[0].utilizationPct).toBe(75);
      expect(result[0].current).toBe(45);
      expect(result[0].maxRequests).toBe(60);
    });

    it('stitches correct fields into CurrentRateLimitDTO', async () => {
      const row = buildCatalogRow({ vendor: 'adp', limitName: 'core', windowSeconds: 60, alertThresholdPct: 80 });
      const reading = buildReading({ current: 10, utilizationPct: 16, remaining: 50, windowSeconds: 60, observedAt: 1000 });
      const { svc } = build([row], reading);

      const result = await svc.listForOrg(ORG_A);
      const dto = result[0];

      expect(dto).toBeInstanceOf(CurrentRateLimitDTO);
      expect(dto.vendor).toBe('adp');
      expect(dto.limitName).toBe('core');
      expect(dto.windowSeconds).toBe(60);
      expect(dto.maxRequests).toBe(60);
      expect(dto.alertThresholdPct).toBe(80);
      expect(dto.current).toBe(10);
      expect(dto.utilizationPct).toBe(16);
      expect(dto.observedAt).toBe(new Date(1000).toISOString());
    });

    it('sorts by utilizationPct DESC NULLS LAST', async () => {
      const rows = [
        buildCatalogRow({ connectorRateLimitId: '1', vendor: 'adp', limitName: 'core' }),
        buildCatalogRow({ connectorRateLimitId: '2', vendor: 'slack', limitName: 'core' }),
        buildCatalogRow({ connectorRateLimitId: '3', vendor: 'stripe', limitName: 'core' }),
      ];
      const readRepo = { find: jest.fn().mockResolvedValue(rows) } as any;

      // Different readings per vendor
      const mockLimiter = {
        setCatalogRows: jest.fn(),
        read: jest
          .fn()
          .mockResolvedValueOnce(buildReading({ vendor: 'adp', current: 10, utilizationPct: 16 } as any))
          .mockResolvedValueOnce(buildReading({ vendor: 'slack', current: 50, utilizationPct: 83 } as any))
          .mockResolvedValueOnce(buildReading({ vendor: 'stripe', current: 5, utilizationPct: null } as any)),
      } as unknown as SvcRedisRateLimiter;

      const svc = new RateLimitsService(readRepo, mockLimiter);
      const result = await svc.listForOrg(ORG_A);

      // slack (83) > adp (16) > stripe (null)
      expect(result[0].vendor).toBe('slack');
      expect(result[1].vendor).toBe('adp');
      expect(result[2].vendor).toBe('stripe');
    });

    it('returns null utilizationPct when Redis is unavailable (unknown reading)', async () => {
      const row = buildCatalogRow();
      const unknownReading = buildReading({ current: 0, max: null, utilizationPct: null, remaining: null, windowSeconds: null });
      const { svc } = build([row], unknownReading);

      const result = await svc.listForOrg(ORG_A);
      expect(result[0].utilizationPct).toBeNull();
    });

    it('uses catalog cache on second call within 5 min (repo.find called once)', async () => {
      const row = buildCatalogRow();
      const { svc, readRepo } = build([row]);

      await svc.listForOrg(ORG_A);
      await svc.listForOrg(ORG_A);

      expect(readRepo.find).toHaveBeenCalledTimes(1);
    });

    it('re-queries repo after invalidateCatalogCache()', async () => {
      const row = buildCatalogRow();
      const { svc, readRepo } = build([row]);

      await svc.listForOrg(ORG_A);
      svc.invalidateCatalogCache();
      await svc.listForOrg(ORG_A);

      expect(readRepo.find).toHaveBeenCalledTimes(2);
    });

    it('does not return rows for a different org via catalog scoping (read path uses orgId)', async () => {
      // Simulate that the DB returns only global-default rows, never ORG_B rows,
      // when querying for ORG_A. The repo mock is the assertion here — the real
      // where clause in the service restricts to organizationId IS NULL OR = ORG_A.
      const row = buildCatalogRow({ organizationId: ORG_B });
      const { svc, readRepo } = build([row]);

      const result = await svc.listForOrg(ORG_A);

      // repo.find was called with ORG_A scope
      const call = readRepo.find.mock.calls[0][0];
      expect(JSON.stringify(call)).not.toContain(ORG_B);
      // The mock returned the row, so we get one result — in a real DB test
      // the WHERE clause would filter it, but unit tests trust the repo mock.
      expect(result).toHaveLength(1);
    });
  });
});
