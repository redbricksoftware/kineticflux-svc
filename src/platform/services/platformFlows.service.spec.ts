import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { Repository } from 'typeorm';
import { Flow, FlowVersion } from '@kineticflux/shared-dto';
import { PlatformFlowsService, deriveConnectorVendors } from './platformFlows.service.js';

// Local type for the chainable QB mock used by PlatformFlowsService.listFlows.
interface FlowsListQbMock {
  innerJoin: jest.Mock;
  leftJoin: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  limit: jest.Mock;
  getRawMany: jest.Mock;
}

describe('PlatformFlowsService', () => {
  let svc: PlatformFlowsService;
  let flows: jest.Mocked<Pick<Repository<Flow>, 'createQueryBuilder' | 'findOne'>>;
  let versions: jest.Mocked<Pick<Repository<FlowVersion>, 'findOne'>>;

  function makeListQb(rawRows: unknown[]): FlowsListQbMock {
    return {
      innerJoin: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rawRows),
    };
  }

  // P2: cast the QB mock to SelectQueryBuilder at the mock-return boundary
  function asQb(qb: FlowsListQbMock): ReturnType<Repository<Flow>['createQueryBuilder']> {
    return qb as unknown as ReturnType<Repository<Flow>['createQueryBuilder']>;
  }

  /** Minimal manifest fixtures covering two connector vendors + two non-connector sentinels. */
  const TEST_MANIFESTS = [
    { componentId: 'slack.send-message', vendor: 'slack', name: 'send-message', displayName: 'Send Message', description: '', icon: '', category: 'CONNECTOR' as never, inputs: [], outputs: [] },
    { componentId: 'slack.list-channels', vendor: 'slack', name: 'list-channels', displayName: 'List Channels', description: '', icon: '', category: 'CONNECTOR' as never, inputs: [], outputs: [] },
    { componentId: 'stripe.create-charge', vendor: 'stripe', name: 'create-charge', displayName: 'Create Charge', description: '', icon: '', category: 'CONNECTOR' as never, inputs: [], outputs: [] },
    { componentId: 'core.loop', vendor: 'core', name: 'loop', displayName: 'Loop', description: '', icon: '', category: 'FLOW_CONTROL' as never, inputs: [], outputs: [] },
    { componentId: 'kineticflux.llm', vendor: 'kineticflux', name: 'llm', displayName: 'LLM', description: '', icon: '', category: 'AI' as never, inputs: [], outputs: [] },
  ];

  beforeEach(() => {
    flows = { createQueryBuilder: jest.fn(), findOne: jest.fn() };
    versions = { findOne: jest.fn() };
    // P1: cast Pick mocks to full Repository at the constructor seam
    svc = new PlatformFlowsService(flows as unknown as Repository<Flow>, versions as unknown as Repository<FlowVersion>, TEST_MANIFESTS as never);
  });

  describe('listFlows', () => {
    it('returns cursor-paginated rows joined with organization name + externalOrgId; hasMore sets composite nextCursor', async () => {
      const rows = Array.from({ length: 21 }, (_, i) => ({
        flowId: `f${i}`,
        name: `Flow ${i}`,
        organizationId: 'o1',
        organizationName: 'Acme',
        externalOrgId: 'ACME-001',
        isActive: true,
        // Raw query returns the embedded column alias 'updatedDate'
        updatedDate: new Date(2026, 4, 17, 10, 0, 0, i),
        lastEditedByUserId: `u${i}`,
        lastEditedByEmail: `editor${i}@acme.test`,
      }));
      const qb = makeListQb(rows);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));

      const result = await svc.listFlows({ limit: 20 });

      expect(qb.limit).toHaveBeenCalledWith(21);
      expect(result.items).toHaveLength(20);
      expect(result.items[0].externalOrgId).toBe('ACME-001');
      // nextCursor must be a composite (updatedDate, flowId) base64url cursor.
      expect(result.nextCursor).toBeTruthy();
      const decoded = JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
      expect(decoded).toMatchObject({ t: rows[19].updatedDate.toISOString(), i: 'f19' });

      const addSelectArgs = qb.addSelect.mock.calls.map((c: string[]) => c.join(' '));
      expect(addSelectArgs.some((s) => s.includes('externalOrgId'))).toBe(true);
      expect(addSelectArgs.some((s) => s.includes('organizationName') || s.includes('o.name'))).toBe(true);
      expect(addSelectArgs.some((s) => s.includes('lastEditedByUserId'))).toBe(true);
      expect(addSelectArgs.some((s) => s.includes('lastEditedByEmail'))).toBe(true);
      expect(result.items[0].lastEditedByUserId).toBe('u0');
      expect(result.items[0].lastEditedByEmail).toBe('editor0@acme.test');
      // Both sort columns must be DESC so the `(col1, col2) < (:p1, :p2)` keyset predicate is coherent.
      expect(qb.addOrderBy).toHaveBeenCalledWith('f.flowId', 'DESC');
    });

    it('applies deletedDate IS NULL filter to exclude soft-deleted flows', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      await svc.listFlows({ limit: 20 });
      const allCalls = [...(qb.andWhere.mock.calls as unknown[][]), ...(qb.where.mock.calls as unknown[][])].map((c) => c.join(' '));
      expect(allCalls.some((c) => c.toLowerCase().includes('deleteddate is null') || c.toLowerCase().includes('deletedate is null') || c.toLowerCase().includes('deleted_date is null') || c.includes('deletedDate IS NULL'))).toBe(true);
    });

    it('decodes a composite cursor and applies (updatedDate, flowId) < (:cAt, :cId) predicate', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      const cursorPayload = Buffer.from(JSON.stringify({ t: '2026-05-01T00:00:00.000Z', i: 'flow-uuid' })).toString('base64url');
      await svc.listFlows({ limit: 20, cursor: cursorPayload });
      const cursorCalls = (qb.andWhere.mock.calls as Array<[string, Record<string, unknown>]>).filter(([sql]) => typeof sql === 'string' && sql.includes('cAt'));
      expect(cursorCalls.length).toBeGreaterThanOrEqual(1);
      const [sql, params] = cursorCalls[0];
      expect(sql).toContain('updatedDate');
      expect(params).toMatchObject({ cAt: '2026-05-01T00:00:00.000Z', cId: 'flow-uuid' });
    });

    it('ignores a malformed cursor gracefully (no predicate applied)', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      await svc.listFlows({ limit: 20, cursor: 'garbage-not-valid' });
      const cursorCalls = (qb.andWhere.mock.calls as Array<[string, unknown]>).filter(([sql]) => typeof sql === 'string' && sql.includes('cAt'));
      expect(cursorCalls).toHaveLength(0);
    });

    it('applies organizationId filter when provided', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      await svc.listFlows({ limit: 20, organizationId: 'o42' });
      const calls = qb.andWhere.mock.calls.map((c: string[]) => c.join(' '));
      expect(calls.some((c) => c.includes('organizationId'))).toBe(true);
    });

    // ─── HIGH 2: LIKE metacharacter escaping ──────────────────────────

    it('escapes % in search term so it does not wildcard-broaden the match', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      await svc.listFlows({ limit: 20, search: '%' });

      // The andWhere call for search must use ESCAPE '~' and escape the % char.
      const searchCall = (qb.andWhere.mock.calls as Array<[string, Record<string, string>]>).find(([sql]) => typeof sql === 'string' && sql.toLowerCase().includes('like'));
      expect(searchCall).toBeDefined();
      const [sql, params] = searchCall!;
      // SQL must include ESCAPE clause.
      expect(sql.toLowerCase()).toContain("escape '~'");
      // The bound parameter must have the % escaped as ~%.
      expect(params['s']).toBe('%~%%');
    });

    it('escapes _ in search term so it does not act as single-char wildcard', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      await svc.listFlows({ limit: 20, search: 'test_flow' });

      const searchCall = (qb.andWhere.mock.calls as Array<[string, Record<string, string>]>).find(([sql]) => typeof sql === 'string' && sql.toLowerCase().includes('like'));
      expect(searchCall).toBeDefined();
      const [sql, params] = searchCall!;
      expect(sql.toLowerCase()).toContain("escape '~'");
      // _ must be escaped as ~_
      expect(params['s']).toBe('%test~_flow%');
    });

    it('escapes ~ in search term (the escape character itself)', async () => {
      const qb = makeListQb([]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      await svc.listFlows({ limit: 20, search: 'a~b' });

      const searchCall = (qb.andWhere.mock.calls as Array<[string, Record<string, string>]>).find(([sql]) => typeof sql === 'string' && sql.toLowerCase().includes('like'));
      expect(searchCall).toBeDefined();
      const [, params] = searchCall!;
      // ~ must be escaped as ~~
      expect(params['s']).toBe('%a~~b%');
    });

    it('returns nextCursor null when fewer than limit rows', async () => {
      const qb = makeListQb([
        {
          flowId: 'f1',
          name: 'F',
          organizationId: 'o1',
          organizationName: 'A',
          externalOrgId: null,
          isActive: true,
          updatedDate: new Date(),
          lastEditedByUserId: null,
          lastEditedByEmail: null,
        },
      ]);
      flows.createQueryBuilder.mockReturnValue(asQb(qb));
      const result = await svc.listFlows({ limit: 20 });
      expect(result.nextCursor).toBeNull();
    });
  });

  describe('getFlowDetail', () => {
    it('returns the published flow version data', async () => {
      // P3: cast partial Flow fixture at the mock boundary — only the fields read by getFlowDetail matter
      flows.findOne.mockResolvedValue({
        flowId: 'f1',
        organizationId: 'o1',
        name: 'F',
        publishedVersionId: 'v1',
        draftVersionId: null,
        standardFields: { updatedDate: new Date('2026-05-17T10:00:00Z'), modifiedByUser: null },
        organization: { name: 'Acme', externalOrgId: 'ACME-001', organizationId: 'o1', slug: '', isActive: true, runsMaxConcurrent: 10, runsPriorityTier: 'STANDARD', assistMode: 'DISABLED', flowFailureContacts: [], standardFields: null },
      } as unknown as Flow);
      // P3: cast partial FlowVersion fixture at the mock boundary
      versions.findOne.mockResolvedValue({ flowVersionId: 'v1', data: { nodes: [], edges: [] } } as unknown as FlowVersion);
      const result = await svc.getFlowDetail('o1', 'f1');
      expect(result.flowId).toBe('f1');
      expect(result.data).toEqual({ nodes: [], edges: [] });
      expect(result.externalOrgId).toBe('ACME-001');
      expect(result.organizationName).toBe('Acme');
    });

    it('shows staff no plain credential of a trigger (svc-933-05)', async () => {
      const svc = new PlatformFlowsService(flows as never, versions as never, ALL_MANIFESTS);
      flows.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1', name: 'F', publishedVersionId: 'v1', draftVersionId: null } as unknown as Flow);
      const node = (data: object) => ({ id: 'n1', position: { x: 0, y: 0 }, data });
      versions.findOne.mockResolvedValue({ flowVersionId: 'v1', data: { nodes: [node({ componentId: 'generic.webhook_trigger', apiKey: 'hunter2', samplePayload: '{}' })], edges: [] } } as unknown as FlowVersion);
      expect((await svc.getFlowDetail('o1', 'f1')).data).toEqual({ nodes: [node({ componentId: 'generic.webhook_trigger', apiKey: '[REDACTED]', samplePayload: '{}' })], edges: [] });
    });

    it('falls back to draft version when no published exists', async () => {
      flows.findOne.mockResolvedValue({
        flowId: 'f1',
        organizationId: 'o1',
        name: 'F',
        publishedVersionId: null,
        draftVersionId: 'v2',
        standardFields: { updatedDate: new Date(), modifiedByUser: null },
        organization: { name: 'X', externalOrgId: null, organizationId: 'o1', slug: '', isActive: true, runsMaxConcurrent: 10, runsPriorityTier: 'STANDARD', assistMode: 'DISABLED', flowFailureContacts: [], standardFields: null },
      } as unknown as Flow);
      // P3: cast — the node item is a plain object; FlowNode id/position/data fields not needed by service logic
      versions.findOne.mockResolvedValue({ flowVersionId: 'v2', data: { nodes: [{ id: 'n1', position: { x: 0, y: 0 }, data: {} }], edges: [] } } as unknown as FlowVersion);
      const result = await svc.getFlowDetail('o1', 'f1');
      expect(result.data).toEqual({ nodes: [{ id: 'n1', position: { x: 0, y: 0 }, data: {} }], edges: [] });
    });

    it('throws NotFoundException when flow does not exist', async () => {
      flows.findOne.mockResolvedValue(null);
      await expect(svc.getFlowDetail('o1', 'f1')).rejects.toThrow(/not found/i);
    });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Pure helper: deriveConnectorVendors
// ──────────────────────────────────────────────────────────────────────────────

describe('deriveConnectorVendors', () => {
  const vendorMap = new Map([
    ['slack.send-message', 'slack'],
    ['slack.list-channels', 'slack'],
    ['stripe.create-charge', 'stripe'],
    ['core.loop', 'core'],
    ['core.if-then-split', 'core'],
    ['kineticflux.llm', 'kineticflux'],
    ['system.halt', 'system'],
  ]);

  it('returns [] for null graph', () => {
    expect(deriveConnectorVendors(null, vendorMap)).toEqual([]);
  });

  it('returns [] for undefined graph', () => {
    expect(deriveConnectorVendors(undefined, vendorMap)).toEqual([]);
  });

  it('returns [] for graph with no nodes', () => {
    expect(deriveConnectorVendors({ nodes: [], edges: [] }, vendorMap)).toEqual([]);
  });

  it('returns distinct connector vendors sorted alphabetically, excluding core and kineticflux sentinels', () => {
    const graph = {
      nodes: [
        { id: 'n1', position: { x: 0, y: 0 }, data: { componentId: 'slack.send-message' } },
        { id: 'n2', position: { x: 0, y: 0 }, data: { componentId: 'stripe.create-charge' } },
        { id: 'n3', position: { x: 0, y: 0 }, data: { componentId: 'core.loop' } },
        { id: 'n4', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } },
      ],
      edges: [],
    };
    expect(deriveConnectorVendors(graph, vendorMap)).toEqual(['slack', 'stripe']);
  });

  it('deduplicates the same vendor appearing on multiple nodes', () => {
    const graph = {
      nodes: [
        { id: 'n1', position: { x: 0, y: 0 }, data: { componentId: 'slack.send-message' } },
        { id: 'n2', position: { x: 0, y: 0 }, data: { componentId: 'slack.list-channels' } },
      ],
      edges: [],
    };
    expect(deriveConnectorVendors(graph, vendorMap)).toEqual(['slack']);
  });

  it('ignores nodes with unknown componentId (not in manifest map)', () => {
    const graph = {
      nodes: [
        { id: 'n1', position: { x: 0, y: 0 }, data: { componentId: 'unknown.widget' } },
        { id: 'n2', position: { x: 0, y: 0 }, data: { componentId: 'stripe.create-charge' } },
      ],
      edges: [],
    };
    expect(deriveConnectorVendors(graph, vendorMap)).toEqual(['stripe']);
  });

  it('ignores nodes with missing or non-string componentId', () => {
    const graph = {
      nodes: [
        { id: 'n1', position: { x: 0, y: 0 }, data: {} },
        { id: 'n2', position: { x: 0, y: 0 }, data: { componentId: 42 } },
        { id: 'n3', position: { x: 0, y: 0 }, data: { componentId: 'slack.send-message' } },
      ],
      edges: [],
    };
    expect(deriveConnectorVendors(graph, vendorMap)).toEqual(['slack']);
  });

  it('excludes system vendor alongside core and kineticflux', () => {
    const graph = {
      nodes: [
        { id: 'n1', position: { x: 0, y: 0 }, data: { componentId: 'system.halt' } },
        { id: 'n2', position: { x: 0, y: 0 }, data: { componentId: 'core.if-then-split' } },
        { id: 'n3', position: { x: 0, y: 0 }, data: { componentId: 'stripe.create-charge' } },
      ],
      edges: [],
    };
    expect(deriveConnectorVendors(graph, vendorMap)).toEqual(['stripe']);
  });

  it('returns [] when all nodes are non-connector vendors', () => {
    const graph = {
      nodes: [
        { id: 'n1', position: { x: 0, y: 0 }, data: { componentId: 'core.loop' } },
        { id: 'n2', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } },
      ],
      edges: [],
    };
    expect(deriveConnectorVendors(graph, vendorMap)).toEqual([]);
  });
});
