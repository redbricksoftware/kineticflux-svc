import { NotFoundException } from '@nestjs/common';
import { ConnectorInstanceUsage, FlowVersion } from '@kineticflux/shared-dto';
import { EntityManager } from 'typeorm';
import { FlowVersionService } from './flowVersion.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ACTOR = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VERSION_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const EMPTY_GRAPH = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

function buildVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: VERSION_ID,
    organizationId: ORG,
    flowId: FLOW_ID,
    versionNumber: 1,
    data: EMPTY_GRAPH,
    publishedAt: null,
    createdByUserId: ACTOR,
    standardFields: { createdDate: new Date('2024-01-01'), updatedDate: new Date('2024-01-02') } as any,
    ...overrides,
  } as FlowVersion;
}

function buildSut(versionReadOverrides: Partial<ReturnType<typeof makeVersionRepo>> = {}) {
  const versionWriteRepo = makeVersionRepo();
  const versionReadRepo = { ...makeVersionRepo(), ...versionReadOverrides };

  const sut = new FlowVersionService(versionWriteRepo as never, versionReadRepo as never);

  return { sut, versionWriteRepo, versionReadRepo };
}

function makeVersionRepo() {
  return {
    findOne: jest.fn(),
    find: jest.fn(),
    findByIds: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
}

function makeEm(overrides: Partial<EntityManager> = {}): EntityManager {
  return {
    query: jest.fn().mockResolvedValue([{ next: 1 }]),
    create: jest.fn().mockImplementation((_cls, data) => data),
    save: jest.fn(),
    findOne: jest.fn(),
    delete: jest.fn().mockResolvedValue({ affected: 0 }),
    insert: jest.fn().mockResolvedValue({ identifiers: [] }),
    ...overrides,
  } as unknown as EntityManager;
}

describe('FlowVersionService.createNewVersion', () => {
  it('computes next versionNumber via MAX+1 query', async () => {
    const v = buildVersion({ versionNumber: 2, flowVersionId: 'v2-id' });
    const em = makeEm({
      query: jest.fn().mockResolvedValue([{ next: 2 }]),
      save: jest.fn().mockResolvedValue(v),
    });
    const { sut } = buildSut();

    const result = await sut.createNewVersion(em, {
      organizationId: ORG,
      flowId: FLOW_ID,
      createdByUserId: ACTOR,
      data: EMPTY_GRAPH,
    });

    expect(em.query).toHaveBeenCalledWith(expect.stringContaining('COALESCE(MAX'), [FLOW_ID]);
    expect(em.save).toHaveBeenCalled();
    expect(result.versionNumber).toBe(2);
  });

  it('uses overrideVersionNumber when provided (skips MAX query)', async () => {
    const v = buildVersion({ versionNumber: 1 });
    const em = makeEm({
      save: jest.fn().mockResolvedValue(v),
    });
    const { sut } = buildSut();

    await sut.createNewVersion(em, {
      organizationId: ORG,
      flowId: FLOW_ID,
      createdByUserId: ACTOR,
      data: EMPTY_GRAPH,
      overrideVersionNumber: 1,
    });

    // query should NOT be called when override is set
    expect(em.query).not.toHaveBeenCalled();
    expect(em.create).toHaveBeenCalledWith(FlowVersion, expect.objectContaining({ versionNumber: 1 }));
  });
});

describe('FlowVersionService.findOneScoped', () => {
  it('returns the version when found for the correct org+flow', async () => {
    const v = buildVersion();
    const { sut, versionReadRepo } = buildSut({
      findOne: jest.fn().mockResolvedValue(v),
    });

    const result = await sut.findOneScoped(ORG, FLOW_ID, VERSION_ID);

    expect(versionReadRepo.findOne).toHaveBeenCalledWith({
      where: { flowVersionId: VERSION_ID, flowId: FLOW_ID, organizationId: ORG },
    });
    expect(result).toBe(v);
  });

  it('returns null for cross-org IDs (no NotFoundException leak)', async () => {
    const { sut, versionReadRepo } = buildSut({
      findOne: jest.fn().mockResolvedValue(null),
    });

    const result = await sut.findOneScoped('other-org', FLOW_ID, VERSION_ID);

    expect(result).toBeNull();
    // Org-scoping is enforced by the where clause
    expect(versionReadRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'other-org' }) }));
  });
});

describe('FlowVersionService.findDetailScoped', () => {
  it('throws NotFoundException for unknown versionId', async () => {
    const { sut } = buildSut({
      findOne: jest.fn().mockResolvedValue(null),
    });

    await expect(sut.findDetailScoped(ORG, FLOW_ID, 'unknown-uuid')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns detail DTO including data graph', async () => {
    const v = buildVersion({ data: { nodes: [{ id: 'n1' } as any], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } });
    const { sut } = buildSut({
      findOne: jest.fn().mockResolvedValue(v),
    });

    const result = await sut.findDetailScoped(ORG, FLOW_ID, VERSION_ID);

    expect(result.flowVersionId).toBe(VERSION_ID);
    expect(result.data).toEqual(v.data);
  });
});

describe('FlowVersionService.syncConnectorInstanceUsages', () => {
  const INSTANCE_A = '11111111-aaaa-aaaa-aaaa-111111111111';
  const INSTANCE_B = '22222222-bbbb-bbbb-bbbb-222222222222';

  it('clears prior junction rows for the flowVersionId before inserting (idempotent re-sync)', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    await sut.syncConnectorInstanceUsages(em, ORG, FLOW_ID, VERSION_ID, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });

    expect(em.delete).toHaveBeenCalledWith(ConnectorInstanceUsage, { flowVersionId: VERSION_ID });
    expect(em.insert).not.toHaveBeenCalled();
  });

  it('extracts (vertexId, connectorInstanceId, label) tuples; falls back to vertexId when label is empty', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    const graph = {
      nodes: [
        { id: 'node-1', data: { connectorInstanceId: INSTANCE_A, label: 'S3 Upload' } as any },
        { id: 'node-2', data: { connectorInstanceId: INSTANCE_B, label: '   ' } as any },
        { id: 'node-3', data: {} as any },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.syncConnectorInstanceUsages(em, ORG, FLOW_ID, VERSION_ID, graph);

    expect(em.insert).toHaveBeenCalledWith(
      ConnectorInstanceUsage,
      expect.arrayContaining([
        expect.objectContaining({ vertexId: 'node-1', connectorInstanceId: INSTANCE_A, vertexName: 'S3 Upload' }),
        expect.objectContaining({ vertexId: 'node-2', connectorInstanceId: INSTANCE_B, vertexName: 'node-2' }),
      ]),
    );
    const inserted = (em.insert as jest.Mock).mock.calls[0][1] as unknown[];
    expect(inserted).toHaveLength(2);
  });

  it('skips nodes whose connectorInstanceId is not a UUID (defensive — malformed graphs do not poison the table)', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    const graph = {
      nodes: [
        { id: 'good', data: { connectorInstanceId: INSTANCE_A } as any },
        { id: 'bad', data: { connectorInstanceId: 'not-a-uuid' } as any },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.syncConnectorInstanceUsages(em, ORG, FLOW_ID, VERSION_ID, graph);

    const inserted = (em.insert as jest.Mock).mock.calls[0][1] as { vertexId: string }[];
    expect(inserted.map((r) => r.vertexId)).toEqual(['good']);
  });

  it('dedupes by vertexId so a duplicate node id in the graph cannot break the unique index', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    const graph = {
      nodes: [
        { id: 'dup', data: { connectorInstanceId: INSTANCE_A } as any },
        { id: 'dup', data: { connectorInstanceId: INSTANCE_B } as any },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.syncConnectorInstanceUsages(em, ORG, FLOW_ID, VERSION_ID, graph);

    const inserted = (em.insert as jest.Mock).mock.calls[0][1] as unknown[];
    expect(inserted).toHaveLength(1);
  });
});

describe('FlowVersionService.createNewVersion — junction wiring', () => {
  it('syncs junction rows inside the same transaction as the version save', async () => {
    const saved = buildVersion({ versionNumber: 1, flowVersionId: VERSION_ID });
    const graph = {
      nodes: [{ id: 'v1', data: { connectorInstanceId: '99999999-9999-9999-9999-999999999999' } as any }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const em = makeEm({
      save: jest.fn().mockResolvedValue(saved),
    });
    const { sut } = buildSut();

    await sut.createNewVersion(em, {
      organizationId: ORG,
      flowId: FLOW_ID,
      createdByUserId: ACTOR,
      data: graph,
      overrideVersionNumber: 1,
    });

    expect(em.save).toHaveBeenCalled();
    expect(em.delete).toHaveBeenCalledWith(ConnectorInstanceUsage, { flowVersionId: VERSION_ID });
    expect(em.insert).toHaveBeenCalledWith(ConnectorInstanceUsage, expect.any(Array));
  });
});

describe('FlowVersionService.listForFlow', () => {
  it('returns items in descending order with hasMore=false when under limit', async () => {
    const v1 = buildVersion({ versionNumber: 1 });
    const v2 = buildVersion({ flowVersionId: 'v2', versionNumber: 2 });

    const mockQb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([v2, v1]),
    };

    const { sut, versionReadRepo } = buildSut({
      createQueryBuilder: jest.fn().mockReturnValue(mockQb),
      findOne: jest.fn().mockResolvedValue(null), // no cursor
    });

    const result = await sut.listForFlow(ORG, FLOW_ID, 50);

    expect(result.hasMore).toBe(false);
    expect(result.items).toHaveLength(2);
    expect(result.items[0].versionNumber).toBe(2);
    expect(result.items[1].versionNumber).toBe(1);
  });

  it('sets hasMore=true when more items exist beyond limit', async () => {
    // Simulate 3 results for limit=2 (we fetch limit+1)
    const versions = [3, 2, 1].map((n) => buildVersion({ flowVersionId: `v${n}`, versionNumber: n }));

    const mockQb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(versions), // returns 3
    };

    const { sut } = buildSut({
      createQueryBuilder: jest.fn().mockReturnValue(mockQb),
      findOne: jest.fn().mockResolvedValue(null),
    });

    const result = await sut.listForFlow(ORG, FLOW_ID, 2);

    expect(result.hasMore).toBe(true);
    expect(result.items).toHaveLength(2); // sliced to limit
  });
});
