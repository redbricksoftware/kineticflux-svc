import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConnectorInstanceUsage, FlowVersion } from '@kineticflux/shared-dto';
import type { FlowNode } from '@kineticflux/shared-dto';
import { EntityManager, QueryFailedError, Repository } from 'typeorm';
import { FlowVersionService } from './flowVersion.service.js';

// Plain jest.Mock bag for the EntityManager surface the service touches; cast
// to EntityManager only when passed to the service.
interface MockEm {
  query: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  findOne: jest.Mock;
  delete: jest.Mock;
  insert: jest.Mock;
}

function asEm(em: MockEm): EntityManager {
  return em as unknown as EntityManager;
}

// Minimal ReactFlow node stub: only id + data are read by the service's
// connector-instance-usage projection.
function buildNode(id: string, data: Record<string, unknown> = {}): FlowNode {
  return { id, data } as unknown as FlowNode;
}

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
    standardFields: { createdDate: new Date('2024-01-01'), updatedDate: new Date('2024-01-02') } as FlowVersion['standardFields'],
    ...overrides,
  } as FlowVersion;
}

function buildSut(versionReadOverrides: Partial<ReturnType<typeof makeVersionRepo>> = {}) {
  const versionWriteRepo = makeVersionRepo();
  const versionReadRepo = { ...makeVersionRepo(), ...versionReadOverrides };

  const sut = new FlowVersionService(versionWriteRepo as unknown as Repository<FlowVersion>, versionReadRepo as unknown as Repository<FlowVersion>);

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

function makeEm(overrides: Partial<MockEm> = {}): MockEm {
  return {
    // Every connector instance that is asked for exists.
    query: jest.fn((sql: string, params: unknown[]) => Promise.resolve(sql.includes('connector_instances') ? (params[1] as string[]).map((connectorInstanceId) => ({ connectorInstanceId })) : [{ next: 1 }])),
    create: jest.fn().mockImplementation((_cls: unknown, data: unknown) => data),
    save: jest.fn(),
    findOne: jest.fn(),
    delete: jest.fn().mockResolvedValue({ affected: 0 }),
    insert: jest.fn().mockResolvedValue({ identifiers: [] }),
    ...overrides,
  };
}

describe('FlowVersionService.createNewVersion', () => {
  it('computes next versionNumber via MAX+1 query', async () => {
    const v = buildVersion({ versionNumber: 2, flowVersionId: 'v2-id' });
    const em = makeEm({
      query: jest.fn().mockResolvedValue([{ next: 2 }]),
      save: jest.fn().mockResolvedValue(v),
    });
    const { sut } = buildSut();

    const result = await sut.createNewVersion(asEm(em), {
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

    await sut.createNewVersion(asEm(em), {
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

  it('maps a Postgres 23505 unique-violation on (flowId, versionNumber) to a 409 ConflictException, not a 500', async () => {
    // The pg driverError carries the SQLSTATE on `.code`; it is an Error subclass.
    const dupErr = new QueryFailedError('insert', [], Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }));
    const em = makeEm({
      save: jest.fn().mockRejectedValue(dupErr),
    });
    const { sut } = buildSut();

    await expect(
      sut.createNewVersion(asEm(em), {
        organizationId: ORG,
        flowId: FLOW_ID,
        createdByUserId: ACTOR,
        data: EMPTY_GRAPH,
        overrideVersionNumber: 1,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('re-throws non-unique-violation save errors unchanged (does not mask them as conflicts)', async () => {
    const otherErr = new QueryFailedError('insert', [], Object.assign(new Error('null value violates not-null constraint'), { code: '23502' }));
    const em = makeEm({
      save: jest.fn().mockRejectedValue(otherErr),
    });
    const { sut } = buildSut();

    await expect(
      sut.createNewVersion(asEm(em), {
        organizationId: ORG,
        flowId: FLOW_ID,
        createdByUserId: ACTOR,
        data: EMPTY_GRAPH,
        overrideVersionNumber: 1,
      }),
    ).rejects.toBe(otherErr);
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
    const v = buildVersion({ data: { nodes: [buildNode('n1')], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } });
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

    await sut.syncConnectorInstanceUsages(asEm(em), ORG, FLOW_ID, VERSION_ID, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });

    expect(em.delete).toHaveBeenCalledWith(ConnectorInstanceUsage, { flowVersionId: VERSION_ID });
    expect(em.insert).not.toHaveBeenCalled();
  });

  it('extracts (vertexId, connectorInstanceId, label) tuples; falls back to vertexId when label is empty', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    const graph = {
      nodes: [buildNode('node-1', { connectorInstanceId: INSTANCE_A, label: 'S3 Upload' }), buildNode('node-2', { connectorInstanceId: INSTANCE_B, label: '   ' }), buildNode('node-3')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.syncConnectorInstanceUsages(asEm(em), ORG, FLOW_ID, VERSION_ID, graph);

    expect(em.insert).toHaveBeenCalledWith(
      ConnectorInstanceUsage,
      expect.arrayContaining([expect.objectContaining({ vertexId: 'node-1', connectorInstanceId: INSTANCE_A, vertexName: 'S3 Upload' }), expect.objectContaining({ vertexId: 'node-2', connectorInstanceId: INSTANCE_B, vertexName: 'node-2' })]),
    );
    const inserted = (em.insert.mock.calls as unknown[][])[0][1] as unknown[];
    expect(inserted).toHaveLength(2);
  });

  it('skips nodes whose connectorInstanceId is not a UUID (defensive — malformed graphs do not poison the table)', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    const graph = {
      nodes: [buildNode('good', { connectorInstanceId: INSTANCE_A }), buildNode('bad', { connectorInstanceId: 'not-a-uuid' })],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.syncConnectorInstanceUsages(asEm(em), ORG, FLOW_ID, VERSION_ID, graph);

    const inserted = (em.insert.mock.calls as unknown[][])[0][1] as { vertexId: string }[];
    expect(inserted.map((r) => r.vertexId)).toEqual(['good']);
  });

  it('writes one row per vertex and instance, so that a duplicate node id cannot break the unique index', async () => {
    const em = makeEm();
    const { sut } = buildSut();

    const graph = {
      nodes: [buildNode('dup', { connectorInstanceId: INSTANCE_A }), buildNode('dup', { connectorInstanceId: INSTANCE_A })],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    await sut.syncConnectorInstanceUsages(asEm(em), ORG, FLOW_ID, VERSION_ID, graph);

    const inserted = (em.insert.mock.calls as unknown[][])[0][1] as unknown[];
    expect(inserted).toHaveLength(1);
  });

  it('writes a row for each connection of a step that uses two (svc-049-01)', async () => {
    const em = makeEm();
    const { sut } = buildSut();
    const data = { componentId: 'core.rag', embeddingProvider: 'openai', vectorProvider: 'pgvector', embeddingOpenaiCredential: INSTANCE_A, vectorStorePostgresConnection: INSTANCE_B };
    await sut.syncConnectorInstanceUsages(asEm(em), ORG, FLOW_ID, VERSION_ID, { nodes: [buildNode('rag', data)], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    const row = { organizationId: ORG, flowId: FLOW_ID, flowVersionId: VERSION_ID, vertexId: 'rag', vertexName: 'rag' };
    expect(em.insert).toHaveBeenCalledWith(ConnectorInstanceUsage, [
      { ...row, connectorInstanceId: INSTANCE_A },
      { ...row, connectorInstanceId: INSTANCE_B },
    ]);
  });

  it('leaves out a connection that is gone or belongs to another organization, so that the draft can be saved', async () => {
    const em = makeEm({ query: jest.fn().mockResolvedValue([{ connectorInstanceId: INSTANCE_B }]) });
    const { sut } = buildSut();
    const graph = { nodes: [buildNode('a', { connectorInstanceId: INSTANCE_A }), buildNode('b', { connectorInstanceId: INSTANCE_B })], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    await sut.syncConnectorInstanceUsages(asEm(em), ORG, FLOW_ID, VERSION_ID, graph);
    expect(em.insert).toHaveBeenCalledWith(ConnectorInstanceUsage, [expect.objectContaining({ vertexId: 'b' })]);
  });

  it('names the input whose connection is gone, so that the editor can point at it', async () => {
    const em = makeEm({ query: jest.fn().mockResolvedValue([]) });
    const { sut } = buildSut();
    const graph = { nodes: [buildNode('db', { componentId: 'core.database-query', provider: 'postgres', postgresConnection: INSTANCE_A })], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    await expect(sut.lockConnectorInstances(asEm(em), ORG, graph)).rejects.toMatchObject({
      status: 422,
      response: { message: expect.stringContaining('"db"') as string, errors: [{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'db', inputName: 'postgresConnection' }] },
    });
  });
});

describe('FlowVersionService.createNewVersion — junction wiring', () => {
  it('syncs junction rows inside the same transaction as the version save', async () => {
    const saved = buildVersion({ versionNumber: 1, flowVersionId: VERSION_ID });
    const graph = {
      nodes: [buildNode('v1', { connectorInstanceId: '99999999-9999-9999-9999-999999999999' })],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const em = makeEm({
      save: jest.fn().mockResolvedValue(saved),
      query: jest.fn().mockResolvedValue([{ connectorInstanceId: '99999999-9999-9999-9999-999999999999' }]),
    });
    const { sut } = buildSut();

    await sut.createNewVersion(asEm(em), {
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
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([v2, v1]),
    };

    const { sut } = buildSut({
      createQueryBuilder: jest.fn().mockReturnValue(mockQb),
      findOne: jest.fn().mockResolvedValue(null), // no cursor
    });

    const result = await sut.listForFlow(ORG, FLOW_ID, 50);

    expect(result.hasMore).toBe(false);
    expect(result.items).toHaveLength(2);
    expect(result.items[0].versionNumber).toBe(2);
    expect(result.items[1].versionNumber).toBe(1);

    // M13: the list query must NOT hydrate the heavy `data` graph jsonb.
    const projected = (mockQb.select.mock.calls as unknown[][])[0][0] as string[];
    expect(projected).not.toContain('v.data');
    expect(projected).toContain('v.versionNumber');
    expect(projected).toContain('v.standardFields.createdDate');
  });

  it('sets hasMore=true when more items exist beyond limit', async () => {
    // Simulate 3 results for limit=2 (we fetch limit+1)
    const versions = [3, 2, 1].map((n) => buildVersion({ flowVersionId: `v${n}`, versionNumber: n }));

    const mockQb = {
      select: jest.fn().mockReturnThis(),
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
