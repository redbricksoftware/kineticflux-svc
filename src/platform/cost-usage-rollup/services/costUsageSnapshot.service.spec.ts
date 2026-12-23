// svc/src/platform/cost-usage-rollup/services/costUsageSnapshot.service.spec.ts
import { Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { CostUsageSnapshotService } from './costUsageSnapshot.service.js';
import { RunnerComputeProbe } from '../probes/runnerCompute.probe.js';
import { TokenSvcSpendProbe } from '../probes/tokenSvcSpend.probe.js';

// Collaborator/repo mocks are plain jest.Mock bags; cast to the real type only
// at the constructor boundary.
interface MockProbe {
  probe: jest.Mock;
}
interface MockOrgRepo {
  find: jest.Mock;
}

function asSpendProbe(m: MockProbe): TokenSvcSpendProbe {
  return m as unknown as TokenSvcSpendProbe;
}
function asComputeProbe(m: MockProbe): RunnerComputeProbe {
  return m as unknown as RunnerComputeProbe;
}
function asOrgRepo(m: MockOrgRepo): Repository<Organization> {
  return m as unknown as Repository<Organization>;
}

function mkOrgRepo(rows: Array<{ organizationId: string; name: string }>): MockOrgRepo {
  return {
    find: jest.fn().mockResolvedValue(rows),
  };
}

describe('CostUsageSnapshotService', () => {
  it('runs both probes in parallel + derives KPIs + drops all-zero rows + slices top 10', async () => {
    const spend: MockProbe = {
      probe: jest.fn().mockResolvedValue([
        { orgId: 'a', spend24hCents: '100', spend7dCents: '500', eventCount24h: '2', eventCount7d: '5', lastEventAt: 'X' },
        { orgId: 'b', spend24hCents: '50', spend7dCents: '50', eventCount24h: '1', eventCount7d: '1', lastEventAt: 'Y' },
      ]),
    };
    const compute: MockProbe = {
      probe: jest.fn().mockResolvedValue([
        { organizationId: 'a', computeMs24h: '8000', computeMs7d: '15000' },
        { organizationId: 'b', computeMs24h: '12000', computeMs7d: '12000' },
        // Compute-only org that has zero spend and zero compute over 7d → dropped
        { organizationId: 'z', computeMs24h: '0', computeMs7d: '0' },
      ]),
    };
    const orgRepo = mkOrgRepo([
      { organizationId: 'a', name: 'Org A' },
      { organizationId: 'b', name: 'Org B' },
    ]);

    const svc = new CostUsageSnapshotService(asSpendProbe(spend), asComputeProbe(compute), asOrgRepo(orgRepo));
    const snap = await svc.build();

    expect(spend.probe).toHaveBeenCalledTimes(1);
    expect(compute.probe).toHaveBeenCalledTimes(1);

    expect(snap.kpi.totalSpend24hCents).toBe('150');
    expect(snap.kpi.totalComputeMs24h).toBe('20000');
    expect(snap.kpi.activeOrgs24h).toBe(2);

    expect(snap.orgs).toHaveLength(2);
    expect(snap.orgs[0].organizationId).toBe('a');
    expect(snap.orgs[0].organizationName).toBe('Org A');
    expect(snap.topSpenders).toHaveLength(2);
    expect(typeof snap.snapshotAt).toBe('string');
  });

  it('an org of which every cost is unknown is listed and active (D100)', async () => {
    const row = { orgId: 'a', spend24hCents: '0', spend7dCents: '0', eventCount24h: '1', eventCount7d: '1', unknownCostEventCount24h: '1', unknownCostEventCount7d: '1', lastEventAt: 'X' };
    const snap = await new CostUsageSnapshotService(asSpendProbe({ probe: jest.fn().mockResolvedValue([row]) }), asComputeProbe({ probe: jest.fn().mockResolvedValue([]) }), asOrgRepo(mkOrgRepo([]))).build();
    expect(snap.orgs).toEqual([expect.objectContaining({ organizationId: 'a', unknownCostEventCount7d: '1' })]);
    expect(snap.kpi.activeOrgs24h).toBe(1);
  });

  it('surfaces missing org names as null', async () => {
    const spend: MockProbe = { probe: jest.fn().mockResolvedValue([{ orgId: 'gone', spend24hCents: '0', spend7dCents: '25', eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' }]) };
    const compute: MockProbe = { probe: jest.fn().mockResolvedValue([]) };
    const orgRepo = mkOrgRepo([]); // not seeded
    const snap = await new CostUsageSnapshotService(asSpendProbe(spend), asComputeProbe(compute), asOrgRepo(orgRepo)).build();
    expect(snap.orgs[0].organizationName).toBeNull();
  });

  it('slices topSpenders to 10', async () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
      orgId: `o${i.toString().padStart(2, '0')}`,
      spend24hCents: '0',
      spend7dCents: String(1000 - i),
      eventCount24h: '0',
      eventCount7d: '1',
      lastEventAt: 'X',
    }));
    const spend: MockProbe = { probe: jest.fn().mockResolvedValue(rows) };
    const compute: MockProbe = { probe: jest.fn().mockResolvedValue([]) };
    const orgRepo = mkOrgRepo([]);
    const snap = await new CostUsageSnapshotService(asSpendProbe(spend), asComputeProbe(compute), asOrgRepo(orgRepo)).build();
    expect(snap.topSpenders).toHaveLength(10);
    expect(snap.topSpenders[0].organizationId).toBe('o00'); // highest spend7d
  });

  it('issues one bulk org-name query, not N+1', async () => {
    const spend: MockProbe = {
      probe: jest.fn().mockResolvedValue([
        { orgId: 'a', spend24hCents: '0', spend7dCents: '10', eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' },
        { orgId: 'b', spend24hCents: '0', spend7dCents: '5', eventCount24h: '0', eventCount7d: '1', lastEventAt: 'Y' },
      ]),
    };
    const compute: MockProbe = { probe: jest.fn().mockResolvedValue([]) };
    const orgRepo: MockOrgRepo = {
      find: jest.fn().mockResolvedValue([
        { organizationId: 'a', name: 'A' },
        { organizationId: 'b', name: 'B' },
      ]),
    };
    await new CostUsageSnapshotService(asSpendProbe(spend), asComputeProbe(compute), asOrgRepo(orgRepo)).build();
    expect(orgRepo.find).toHaveBeenCalledTimes(1);
  });
});
