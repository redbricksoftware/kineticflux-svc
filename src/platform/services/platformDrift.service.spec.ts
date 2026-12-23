import { Repository } from 'typeorm';
import { Flow } from '@kineticflux/shared-dto';
import { ComponentDriftService } from '../../component-drift/services/component-drift.service.js';
import { PlatformDriftService } from './platformDrift.service.js';

// Local type for the chainable QB mock used by PlatformDriftService.listDrift.
interface DriftQbMock {
  innerJoin: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  limit: jest.Mock;
  getRawMany: jest.Mock;
}

// SVC-BUG-215: cursor is base64url(JSON) — mirrors the service's own codec so
// tests assert on the decoded shape rather than a brittle joined string.
function decodeCursor(cursor: string): { o: string; f: string; v: string } {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o: string; f: string; v: string };
}
function encodeCursor(o: string, f: string, v: string): string {
  return Buffer.from(JSON.stringify({ o, f, v })).toString('base64url');
}

describe('PlatformDriftService', () => {
  let svc: PlatformDriftService;
  let flows: jest.Mocked<Pick<Repository<Flow>, 'createQueryBuilder'>>;
  let drift: jest.Mocked<Pick<ComponentDriftService, 'driftOf'>>;

  function makeQb(rows: unknown[]): DriftQbMock {
    return {
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows.map((r) => ({ ...(r as object), graph: (r as { flowId: string }).flowId }))),
    };
  }

  // P2: cast the QB mock object to the SelectQueryBuilder type at the mock-return boundary.
  // The service only calls the methods present in DriftQbMock; the cast is safe for this seam.
  function asQb(qb: DriftQbMock): ReturnType<Repository<Flow>['createQueryBuilder']> {
    return qb as unknown as ReturnType<Repository<Flow>['createQueryBuilder']>;
  }

  beforeEach(() => {
    flows = { createQueryBuilder: jest.fn() };
    drift = { driftOf: jest.fn() };
    // P1: cast Pick mock to full Repository at the constructor seam
    svc = new PlatformDriftService(flows as unknown as Repository<Flow>, drift as unknown as ComponentDriftService);
  });

  it('flattens per-flow drift into cross-org rows, includes externalOrgId', async () => {
    flows.createQueryBuilder.mockReturnValue(
      asQb(
        makeQb([
          { flowId: 'f1', flowName: 'Flow1', organizationId: 'o1', organizationName: 'Acme', externalOrgId: 'ACME-001' },
          { flowId: 'f2', flowName: 'Flow2', organizationId: 'o2', organizationName: 'Beta', externalOrgId: null },
        ]),
      ),
    );
    drift.driftOf.mockImplementation((graph) => {
      const flowId = graph as unknown as string;
      if (flowId === 'f1') return [{ vertexId: 'v1', componentId: 'comp.a', stampedVersion: 1, liveVersion: 3, hasBreaking: false, entries: [] }];
      return [
        { vertexId: 'v2', componentId: 'comp.b', stampedVersion: 2, liveVersion: 2, hasBreaking: false, entries: [] }, // not drifted; should be filtered out
        { vertexId: 'v3', componentId: 'comp.c', stampedVersion: 1, liveVersion: 5, hasBreaking: true, entries: [] },
      ];
    });

    const result = await svc.listDrift({ limit: 50, cursor: null, minVersionsBehind: 1 });

    expect(drift.driftOf).toHaveBeenCalledTimes(2);
    const driftedRows = result.items;
    expect(driftedRows).toHaveLength(2);
    const f1Row = driftedRows.find((r) => r.flowId === 'f1');
    expect(f1Row?.externalOrgId).toBe('ACME-001');
    expect(f1Row?.versionsBehind).toBe(2);
    const f2Row = driftedRows.find((r) => r.vertexId === 'v3');
    expect(f2Row?.versionsBehind).toBe(4);
    expect(f2Row?.externalOrgId).toBeNull();
  });

  it('applies minVersionsBehind filter', async () => {
    flows.createQueryBuilder.mockReturnValue(asQb(makeQb([{ flowId: 'f', flowName: 'F', organizationId: 'o', organizationName: 'N', externalOrgId: null }])));
    drift.driftOf.mockReturnValue([
      { vertexId: 'a', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] }, // 1 behind, filtered
      { vertexId: 'b', componentId: 'c', stampedVersion: 1, liveVersion: 5, hasBreaking: false, entries: [] }, // 4 behind, kept
    ]);
    const result = await svc.listDrift({ limit: 50, cursor: null, minVersionsBehind: 3 });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].vertexId).toBe('b');
  });

  it('applies componentName filter (substring on componentId)', async () => {
    flows.createQueryBuilder.mockReturnValue(asQb(makeQb([{ flowId: 'f', flowName: 'F', organizationId: 'o', organizationName: 'N', externalOrgId: null }])));
    drift.driftOf.mockReturnValue([
      { vertexId: 'a', componentId: 'slack.send', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] },
      { vertexId: 'b', componentId: 'stripe.charge', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] },
    ]);
    const result = await svc.listDrift({ limit: 50, cursor: null, componentName: 'slack' });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].componentName).toBe('slack.send');
  });

  it('paginates with composite cursor (orgId|flowId|vertexId)', async () => {
    const flowRows = Array.from({ length: 3 }, (_, i) => ({
      flowId: `f${i}`,
      flowName: `F${i}`,
      organizationId: 'o',
      organizationName: 'N',
      externalOrgId: null,
    }));
    flows.createQueryBuilder.mockReturnValue(asQb(makeQb(flowRows)));
    drift.driftOf.mockImplementation(() => [{ vertexId: 'v', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] }]);
    const result = await svc.listDrift({ limit: 2, cursor: null, minVersionsBehind: 1 });
    expect(result.items).toHaveLength(2);
    expect(decodeCursor(result.nextCursor!)).toEqual({ o: 'o', f: 'f1', v: 'v' });
  });

  it('pushes a LIMIT into the flow query and stops computing drift once the page is full', async () => {
    // 10 flows available, page size 3. Each flow yields one drifted vertex, so
    // the page fills after the 3rd flow and we must NOT compute drift for the
    // remaining 7 — the old impl loaded + drifted every flow on every request.
    const qb = makeQb(
      Array.from({ length: 10 }, (_, i) => ({
        flowId: `f${i}`,
        flowName: `F${i}`,
        organizationId: 'o',
        organizationName: 'N',
        externalOrgId: null,
      })),
    );
    flows.createQueryBuilder.mockReturnValue(asQb(qb));
    drift.driftOf.mockImplementation(() => [{ vertexId: 'v', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] }]);

    const result = await svc.listDrift({ limit: 3, cursor: null, minVersionsBehind: 1 });

    expect(qb.limit).toHaveBeenCalled();
    expect(result.items).toHaveLength(3);
    // Bounded: never drift more flows than needed to fill the page.
    expect(drift.driftOf.mock.calls.length).toBeLessThanOrEqual(3);
    expect(decodeCursor(result.nextCursor!)).toEqual({ o: 'o', f: 'f2', v: 'v' });
  });

  // svc-28-F3: cursor resume is deterministic because drift rows are sorted by
  // vertexId ASC before iteration regardless of graph-node insertion order.
  it('svc-28-F3: resume cursor skips vertices correctly when drift is in non-lexical order', async () => {
    // One flow whose drift array is intentionally OUT of lexical order:
    // 'z-vertex' appears first in the array but 'a-vertex' < 'z-vertex' lexically.
    // The page-1 cursor lands on 'a-vertex' (1 item, limit=1).  Without the sort
    // the resume would miss 'z-vertex' (it appeared before 'a-vertex' in the
    // array) or emit duplicates.
    const flowRow = { flowId: 'f1', flowName: 'F1', organizationId: 'o1', organizationName: 'N', externalOrgId: null };

    flows.createQueryBuilder.mockReturnValue(
      asQb(
        makeQb([flowRow, flowRow]), // second call for page 2 (same flow, boundary-inclusive)
      ),
    );

    // Graph node order: z-vertex first, then a-vertex (intentional non-lexical order)
    drift.driftOf.mockReturnValue([
      { vertexId: 'z-vertex', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] },
      { vertexId: 'a-vertex', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] },
    ]);

    // Page 1 — limit=1 — should emit 'a-vertex' (lexically smallest)
    const page1 = await svc.listDrift({ limit: 1, cursor: null, minVersionsBehind: 1 });
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0].vertexId).toBe('a-vertex');
    expect(decodeCursor(page1.nextCursor!)).toEqual({ o: 'o1', f: 'f1', v: 'a-vertex' });

    // Reset the QB mock for the page-2 call
    flows.createQueryBuilder.mockReturnValue(asQb(makeQb([flowRow])));

    // Page 2 — resume from cursor — should emit only 'z-vertex', no duplicates
    const page2 = await svc.listDrift({ limit: 1, cursor: page1.nextCursor!, minVersionsBehind: 1 });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].vertexId).toBe('z-vertex');
    expect(page2.nextCursor).toBeNull();
  });

  // SVC-BUG-215: a malformed cursor must never 500 — it decodes to null and
  // the listing silently restarts from the beginning (matches platformRuns'
  // sibling convention).
  it('SVC-BUG-215: ignores a malformed cursor gracefully instead of throwing', async () => {
    flows.createQueryBuilder.mockReturnValue(asQb(makeQb([{ flowId: 'f', flowName: 'F', organizationId: 'o', organizationName: 'N', externalOrgId: null }])));
    drift.driftOf.mockReturnValue([{ vertexId: 'v1', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] }]);

    await expect(svc.listDrift({ limit: 50, cursor: 'not-valid-base64url-json', minVersionsBehind: 1 })).resolves.toMatchObject({ items: [{ vertexId: 'v1' }] });
    // A cursor with no pipe historically produced `afterFlow=undefined`; the
    // new codec must reject it the same way — no crash, no predicate applied.
    await expect(svc.listDrift({ limit: 50, cursor: 'no-pipe-here', minVersionsBehind: 1 })).resolves.toMatchObject({ items: [{ vertexId: 'v1' }] });
  });

  // SVC-BUG-215: a vertexId containing '|' (user-authored graph JSON) must not
  // corrupt the cursor — the old pipe-joined codec split it into extra parts.
  it('SVC-BUG-215: round-trips a vertexId containing a pipe character without corrupting the cursor', async () => {
    const pipedVertexId = 'loop|iteration|2';
    const cursor = encodeCursor('o1', 'f1', pipedVertexId);
    const decoded = decodeCursor(cursor);
    expect(decoded).toEqual({ o: 'o1', f: 'f1', v: pipedVertexId });

    // Resuming from this cursor must not throw and must decode the full
    // pipe-containing vertexId intact (old `.split('|')` would have produced
    // 4 parts and truncated skipVertexUpTo to just "loop").
    flows.createQueryBuilder.mockReturnValue(asQb(makeQb([{ flowId: 'f1', flowName: 'F1', organizationId: 'o1', organizationName: 'N', externalOrgId: null }])));
    drift.driftOf.mockReturnValue([{ vertexId: pipedVertexId, componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] }]);
    const result = await svc.listDrift({ limit: 50, cursor, minVersionsBehind: 1 });
    // The cursor's own vertex is skipped (already emitted on the prior page).
    expect(result.items).toHaveLength(0);
  });

  describe('when hardly any flow matches (svc-086-06)', () => {
    const all = Array.from({ length: 1200 }, (_, i) => `f${String(i).padStart(4, '0')}`);
    const DRIFTED = 'f0700';
    let read: number;

    beforeEach(() => {
      read = 0;
      flows.createQueryBuilder.mockImplementation(() => {
        const qb = makeQb([]);
        let from = 0;
        qb.andWhere.mockImplementation((sql: string, { af }: { af: string }) => {
          from = all.findIndex((f) => (sql.includes('>= :af') ? f >= af : f > af));
          return qb;
        });
        qb.getRawMany.mockImplementation(() => {
          const batch = from < 0 ? [] : all.slice(from, from + 50);
          read += batch.length;
          return Promise.resolve(batch.map((flowId) => ({ flowId, flowName: flowId, organizationId: 'o', organizationName: 'N', externalOrgId: null, graph: flowId })));
        });
        return asQb(qb);
      });
      drift.driftOf.mockImplementation((graph) => ((graph as unknown as string) === DRIFTED ? [{ vertexId: 'v', componentId: 'c', stampedVersion: 1, liveVersion: 2, hasBreaking: false, entries: [] }] : []));
    });

    it('one request reads a limited number of flows, and the cursor leads to all the others once', async () => {
      const found: string[] = [];
      let cursor: string | null = null;
      let requests = 0;
      do {
        read = 0;
        const page: Awaited<ReturnType<typeof svc.listDrift>> = await svc.listDrift({ limit: 50, cursor });
        expect(read).toBeLessThanOrEqual(500);
        found.push(...page.items.map((r) => r.flowId));
        cursor = page.nextCursor;
      } while (cursor !== null && ++requests < 10);
      expect(requests).toBe(2);
      expect(found).toEqual([DRIFTED]);
      expect(drift.driftOf).toHaveBeenCalledTimes(all.length);
    });
  });
});
