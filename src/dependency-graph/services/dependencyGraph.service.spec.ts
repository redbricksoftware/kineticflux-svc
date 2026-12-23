import { Test } from '@nestjs/testing';
import { type EntityManager } from 'typeorm';
import { getRepositoryToken, getDataSourceToken } from '@nestjs/typeorm';
import { ConnectorInstance, EdgeKindENUM, Flow, FlowDependencyEdge, FlowSecretBinding, NodeTypeENUM, SecretRef } from '@kineticflux/shared-dto';
import { EDGE_EXTRACTOR } from '../extractors/extractor.contract.js';
import { FlowConnectorInstanceExtractor } from '../extractors/flowConnectorInstanceExtractor.js';
import { FlowSecretRefExtractor } from '../extractors/flowSecretRefExtractor.js';
import { DependencyGraphService } from './dependencyGraph.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

// A repository mock bag — plain jest.Mock methods so unbound-method does not
// fire on `expect(repo.find)`. The `let` vars are assigned partial bags cast to
// `MockRepo` at the provider boundary, then accessed via the typed methods here.
interface MockRepo {
  find: jest.Mock;
  findOne: jest.Mock;
  delete: jest.Mock;
  createQueryBuilder: jest.Mock;
}

describe('DependencyGraphService.extractEdgesForFlow', () => {
  let service: DependencyGraphService;
  let edgeRepo: MockRepo;
  let edgeRepoRead: MockRepo;
  let bindingRepo: MockRepo;
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  let em: { delete: jest.Mock; insert: jest.Mock<unknown, [unknown, Partial<FlowDependencyEdge>[]]>; query: jest.Mock; find: jest.Mock; findOne: jest.Mock; getRepository: jest.Mock };

  beforeEach(async () => {
    em = {
      delete: jest.fn(),
      insert: jest.fn() as jest.Mock<unknown, [unknown, Partial<FlowDependencyEdge>[]]>,
      query: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      getRepository: jest.fn(() => ({ find: jest.fn().mockResolvedValue([]) })),
    };
    dataSource = {
      transaction: jest.fn(async (cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)),
      query: jest.fn(),
    };
    edgeRepo = { find: jest.fn() } as unknown as MockRepo;
    edgeRepoRead = { find: jest.fn(), createQueryBuilder: jest.fn() } as unknown as MockRepo;
    em.findOne.mockResolvedValue({
      flowId: 'flow-1',
      organizationId: 'org-1',
      publishedVersionId: 'pv-1',
      draftVersionId: 'dv-1',
      publishedVersion: { flowVersionId: 'pv-1', data: { nodes: [{ id: 'v1', type: 'component', data: { componentId: 'x', componentName: 'A', componentVersion: 1, connectorInstanceId: '11111111-1111-1111-1111-111111111111' } }] } },
    });
    bindingRepo = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;

    // NestJS Test.createTestingModule does not support multi:true + useExisting
    // for Symbol tokens — the container resolves to the last provider rather than
    // aggregating into an array.  We wire the two real extractors as instances and
    // supply the EDGE_EXTRACTOR token as a useValue array so the service receives
    // [FlowConnectorInstanceExtractor, FlowSecretRefExtractor] as expected.
    const connectorExtractor = new FlowConnectorInstanceExtractor();
    const secretRefExtractor = new FlowSecretRefExtractor();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        FlowConnectorInstanceExtractor,
        FlowSecretRefExtractor,
        { provide: EDGE_EXTRACTOR, useExisting: FlowConnectorInstanceExtractor },
        { provide: EDGE_EXTRACTOR, useExisting: FlowSecretRefExtractor },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: edgeRepo },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: edgeRepoRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: {} },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: bindingRepo },
        { provide: getDataSourceToken(), useValue: dataSource },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } },
      ],
    })
      .overrideProvider(EDGE_EXTRACTOR)
      .useValue([connectorExtractor, secretRefExtractor])
      .compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('acquires advisory lock, deletes existing edges, then inserts new ones in one txn', async () => {
    await service.extractEdgesForFlow('flow-1', 'org-1');
    expect(em.query).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['flow-1']);
    expect(em.delete).toHaveBeenCalledWith(FlowDependencyEdge, { sourceId: 'flow-1', organizationId: 'org-1' });
    expect(em.insert).toHaveBeenCalledTimes(1);
    const insertedRows = em.insert.mock.calls[0][1];
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]).toMatchObject({
      organizationId: 'org-1',
      sourceType: NodeTypeENUM.FLOW,
      sourceId: 'flow-1',
      sourceFlowVersionId: 'pv-1',
      targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
      targetId: '11111111-1111-1111-1111-111111111111',
      edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
      sourceVertexId: 'v1',
    });
  });

  it('reads the flow and its secrets once it has the lock, on the connection that writes (svc-049-03)', async () => {
    const order: string[] = [];
    em.query.mockImplementation(() => Promise.resolve(void order.push('lock')));
    const flow: unknown = await em.findOne();
    em.findOne.mockImplementation(() => {
      order.push('flow');
      return Promise.resolve(flow);
    });
    em.getRepository.mockImplementation(() => {
      order.push('secrets');
      return { find: jest.fn().mockResolvedValue([]) };
    });
    await service.extractEdgesForFlow('flow-1', 'org-1');
    expect(order.slice(0, 3)).toEqual(['lock', 'flow', 'secrets']);
  });

  it('clears the edges of a flow without a published version', async () => {
    em.findOne.mockResolvedValue({ flowId: 'flow-1', publishedVersion: null });
    em.delete.mockResolvedValue({ affected: 2 });
    expect(await service.extractEdgesForFlow('flow-1', 'org-1')).toEqual({ edgesAdded: 0, edgesRemoved: 2 });
    expect(em.insert).not.toHaveBeenCalled();
  });

  it('skips insert when extraction returns zero edges', async () => {
    em.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      publishedVersionId: 'pv-1',
      draftVersionId: 'dv-1',
      publishedVersion: { flowVersionId: 'pv-1', data: { nodes: [] } },
    });
    await service.extractEdgesForFlow('flow-1', 'org-1');
    expect(em.delete).toHaveBeenCalled();
    expect(em.insert).not.toHaveBeenCalled();
  });
});

describe('DependencyGraphService inbound/outbound', () => {
  let service: DependencyGraphService;
  let edgeRepoRead: MockRepo;

  beforeEach(async () => {
    edgeRepoRead = { find: jest.fn() } as unknown as MockRepo;
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        { provide: EDGE_EXTRACTOR, useValue: [] },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: edgeRepoRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: { find: jest.fn() } },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn(), query: jest.fn() } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('findInboundEdges filters by (org, targetType, targetId) on the read replica', async () => {
    edgeRepoRead.find.mockResolvedValue([{ flowDependencyEdgeId: 'e1', sourceId: 'flow-1' } as FlowDependencyEdge]);
    const out = await service.findInboundEdges({ organizationId: 'org-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE, targetId: 'ci-1' });
    expect(edgeRepoRead.find).toHaveBeenCalledWith({ where: { organizationId: 'org-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE, targetId: 'ci-1' } });
    expect(out).toHaveLength(1);
  });

  it('findOutboundEdges filters by (org, sourceType, sourceId) on the read replica', async () => {
    edgeRepoRead.find.mockResolvedValue([]);
    await service.findOutboundEdges({ organizationId: 'org-1', sourceType: NodeTypeENUM.FLOW, sourceId: 'flow-1' });
    expect(edgeRepoRead.find).toHaveBeenCalledWith({ where: { organizationId: 'org-1', sourceType: NodeTypeENUM.FLOW, sourceId: 'flow-1' } });
  });
});

describe('DependencyGraphService.findInboundEdgesFresh', () => {
  let service: DependencyGraphService;
  let edgeRepo: MockRepo;

  beforeEach(async () => {
    edgeRepo = { find: jest.fn() } as unknown as MockRepo;
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        { provide: EDGE_EXTRACTOR, useValue: [] },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: edgeRepo },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(Flow, 'read'), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: { find: jest.fn() } },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn(), query: jest.fn() } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('re-extracts any source flow whose max(computedAt) is older than threshold, then returns fresh edges', async () => {
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    const fresh = new Date();
    edgeRepo.find
      .mockResolvedValueOnce([{ sourceId: 'flow-stale', sourceType: NodeTypeENUM.FLOW, computedAt: stale } as FlowDependencyEdge, { sourceId: 'flow-fresh', sourceType: NodeTypeENUM.FLOW, computedAt: fresh } as FlowDependencyEdge])
      .mockResolvedValueOnce([{ sourceId: 'flow-stale', sourceType: NodeTypeENUM.FLOW, computedAt: new Date() } as FlowDependencyEdge, { sourceId: 'flow-fresh', sourceType: NodeTypeENUM.FLOW, computedAt: fresh } as FlowDependencyEdge]);
    const spy = jest.spyOn(service, 'extractEdgesForFlow').mockResolvedValue({ edgesAdded: 0, edgesRemoved: 0 });
    const out = await service.findInboundEdgesFresh({
      organizationId: 'org-1',
      targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
      targetId: 'ci-1',
      refreshIfOlderThanMs: 5 * 60 * 1000,
    });
    expect(spy).toHaveBeenCalledWith('flow-stale', 'org-1');
    expect(spy).not.toHaveBeenCalledWith('flow-fresh', 'org-1');
    expect(out).toHaveLength(2);
  });
});

describe('DependencyGraphService.buildOrgAtlas', () => {
  let service: DependencyGraphService;
  let edgeRepoRead: MockRepo;
  let flowRepoRead: MockRepo;
  let ciRepoRead: MockRepo;
  let srRepoRead: MockRepo;

  beforeEach(async () => {
    edgeRepoRead = { find: jest.fn(), createQueryBuilder: jest.fn() } as unknown as MockRepo;
    flowRepoRead = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    ciRepoRead = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    srRepoRead = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        { provide: EDGE_EXTRACTOR, useValue: [] },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: edgeRepoRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepoRead },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: ciRepoRead },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: srRepoRead },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: { find: jest.fn() } },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn(), query: jest.fn() } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('returns a complete subgraph per page — nodes for every source flow and every distinct target referenced by the page', async () => {
    edgeRepoRead.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      distinct: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([{ sourceId: 'flow-a' }, { sourceId: 'flow-b' }]),
    });
    edgeRepoRead.find.mockResolvedValue([
      { flowDependencyEdgeId: 'e1', sourceId: 'flow-a', sourceType: NodeTypeENUM.FLOW, targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE, edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE } as FlowDependencyEdge,
      { flowDependencyEdgeId: 'e2', sourceId: 'flow-b', sourceType: NodeTypeENUM.FLOW, targetId: 'sr-1', targetType: NodeTypeENUM.SECRET_REF, edgeKind: EdgeKindENUM.FLOW_USES_SECRET_REF } as FlowDependencyEdge,
    ]);
    // Provide name resolution responses for all 4 distinct nodes
    flowRepoRead.find.mockResolvedValue([{ flowId: 'flow-a', name: 'Flow A' } as Flow, { flowId: 'flow-b', name: 'Flow B' } as Flow]);
    ciRepoRead.find.mockResolvedValue([{ connectorInstanceId: 'ci-1', name: 'My Connector' } as ConnectorInstance]);
    srRepoRead.find.mockResolvedValue([{ secretRefId: 'sr-1', name: 'My Secret' } as SecretRef]);

    const out = await service.buildOrgAtlas({ organizationId: 'org-1', limit: 50 });
    expect(out.nodes.map((n) => n.id).sort()).toEqual(['ci-1', 'flow-a', 'flow-b', 'sr-1']);
    expect(out.edges).toHaveLength(2);
    expect(out.nextCursor).toBeNull();
    // Verify names are populated
    const nodeById = Object.fromEntries(out.nodes.map((n) => [n.id, n]));
    expect(nodeById['flow-a'].name).toBe('Flow A');
    expect(nodeById['flow-b'].name).toBe('Flow B');
    expect(nodeById['ci-1'].name).toBe('My Connector');
    expect(nodeById['sr-1'].name).toBe('My Secret');
  });

  // ASMISC-12: nodeTypeFilter is pushed into the distinct-sourceId query (a
  // sourceType IN predicate), not applied in memory after the fetch — so the
  // page contains only matching sources and nextCursor never points past a page
  // of all-filtered-out rows (no phantom 0-node pages).
  it('pushes nodeTypeFilter into SQL as a sourceType IN predicate', async () => {
    const andWhere = jest.fn<unknown, [string, Record<string, unknown>?]>().mockReturnThis();
    edgeRepoRead.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      distinct: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere,
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([{ sourceId: 'flow-a' }]),
    });
    edgeRepoRead.find.mockResolvedValue([
      { flowDependencyEdgeId: 'e1', sourceId: 'flow-a', sourceType: NodeTypeENUM.FLOW, targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE, edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE } as FlowDependencyEdge,
    ]);
    flowRepoRead.find.mockResolvedValue([{ flowId: 'flow-a', name: 'Flow A' } as Flow]);
    ciRepoRead.find.mockResolvedValue([{ connectorInstanceId: 'ci-1', name: 'CI' } as ConnectorInstance]);

    await service.buildOrgAtlas({ organizationId: 'org-1', limit: 50, nodeTypeFilter: [NodeTypeENUM.FLOW] });

    const inCall = andWhere.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('sourceType IN'));
    expect(inCall).toBeDefined();
    expect(inCall?.[1]).toEqual({ nodeTypes: [NodeTypeENUM.FLOW] });
  });

  it('does NOT add a sourceType predicate when nodeTypeFilter is omitted', async () => {
    const andWhere = jest.fn<unknown, [string, Record<string, unknown>?]>().mockReturnThis();
    edgeRepoRead.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      distinct: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere,
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    });

    await service.buildOrgAtlas({ organizationId: 'org-1', limit: 50 });

    const inCall = andWhere.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('sourceType IN'));
    expect(inCall).toBeUndefined();
  });
});

describe('DependencyGraphService.reconcileOrg', () => {
  let service: DependencyGraphService;
  let edgeRepoRead: MockRepo;
  let flowRepoRead: MockRepo;
  let bindingRepo: MockRepo;
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  let em: { delete: jest.Mock; insert: jest.Mock; query: jest.Mock; find: jest.Mock; findOne: jest.Mock; getRepository: jest.Mock };
  let events: { emit: jest.Mock<unknown, [string, Record<string, unknown>]>; sendMessage: jest.Mock };

  beforeEach(async () => {
    em = { delete: jest.fn(), insert: jest.fn(), query: jest.fn(), find: jest.fn().mockResolvedValue([]), findOne: jest.fn(), getRepository: jest.fn(() => ({ find: jest.fn().mockResolvedValue([]) })) };
    dataSource = {
      transaction: jest.fn(async (cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)),
      query: jest.fn(),
    };
    edgeRepoRead = { find: jest.fn(), createQueryBuilder: jest.fn() } as unknown as MockRepo;
    flowRepoRead = {
      find: jest.fn(),
    } as unknown as MockRepo;
    bindingRepo = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    events = { emit: (jest.fn() as jest.Mock<unknown, [string, Record<string, unknown>]>).mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) };

    const connectorExtractor = new FlowConnectorInstanceExtractor();
    const secretRefExtractor = new FlowSecretRefExtractor();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        FlowConnectorInstanceExtractor,
        FlowSecretRefExtractor,
        { provide: EDGE_EXTRACTOR, useExisting: FlowConnectorInstanceExtractor },
        { provide: EDGE_EXTRACTOR, useExisting: FlowSecretRefExtractor },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: edgeRepoRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepoRead },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: bindingRepo },
        { provide: getDataSourceToken(), useValue: dataSource },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    })
      .overrideProvider(EDGE_EXTRACTOR)
      .useValue([connectorExtractor, secretRefExtractor])
      .compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('returns counts and reports driftDetected from the per-flow extract delta (no pre/post outbound diff) — ASMISC-4', async () => {
    // One flow whose published version references ci-real (the truth)
    flowRepoRead.find.mockResolvedValue([
      {
        flowId: 'flow-1',
        organizationId: 'org-1',
        publishedVersionId: 'pv-1',
        draftVersionId: null,
        publishedVersion: {
          flowVersionId: 'pv-1',
          data: { nodes: [{ id: 'v1', type: 'component', data: { componentId: 'x', componentName: 'A', componentVersion: 1, connectorInstanceId: '11111111-1111-1111-1111-111111111111' } }] },
        },
      },
    ] as unknown);
    // ASMISC-4: reconcileOrg no longer issues its own before/after
    // findOutboundEdges round-trips — drift is derived from extractEdgesForFlow's
    // in-transaction key-set diff. The stored-before state is the em.find result
    // INSIDE the extract transaction: a stale edge at ci-99 (removed) vs the
    // freshly-produced edge at ci-11 (added) → driftDetected.
    em.find.mockResolvedValueOnce([
      {
        sourceId: 'flow-1',
        sourceType: NodeTypeENUM.FLOW,
        targetId: '99999999-9999-9999-9999-999999999999',
        targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
        edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
        sourceVertexId: 'v1',
        sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'A', componentVersion: 1 },
      } as FlowDependencyEdge,
    ]);
    // The actual re-extract inside reconcileOrg goes through extractEdgesForFlow, which fetches flow via findOne:
    em.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      publishedVersionId: 'pv-1',
      draftVersionId: null,
      publishedVersion: {
        flowVersionId: 'pv-1',
        data: { nodes: [{ id: 'v1', type: 'component', data: { componentId: 'x', componentName: 'A', componentVersion: 1, connectorInstanceId: '11111111-1111-1111-1111-111111111111' } }] },
      },
    });

    const out = await service.reconcileOrg('org-1');
    expect(out.driftDetected).toBe(true);
    expect(out.flowsScanned).toBe(1);
    expect(out.edgesAdded).toBeGreaterThanOrEqual(1);
    expect(out.edgesRemoved).toBeGreaterThanOrEqual(1);

    // ASMISC-4: the read-replica outbound diff is no longer used by reconcileOrg.
    expect(edgeRepoRead.find).not.toHaveBeenCalled();

    // drift_detected fires for the flow that changed
    const driftCall = events.emit.mock.calls.find((c) => c[0] === 'dependency_graph.drift_detected');
    expect(driftCall).toBeDefined();
    const driftPayload = driftCall?.[1];
    expect(driftPayload).toMatchObject({ organizationId: 'org-1', flowId: 'flow-1' });
    expect(typeof driftPayload?.edgesAdded).toBe('number');
    expect(typeof driftPayload?.edgesRemoved).toBe('number');
    // reconciled fires once at the end with summary totals
    expect(events.emit).toHaveBeenCalledWith('dependency_graph.reconciled', {
      organizationId: 'org-1',
      flowsScanned: 1,
      edgesAdded: out.edgesAdded,
      edgesRemoved: out.edgesRemoved,
      driftDetected: true,
    });
  });
});

describe('DependencyGraphService purges', () => {
  let service: DependencyGraphService;
  let edgeRepoWrite: MockRepo;

  beforeEach(async () => {
    edgeRepoWrite = { delete: jest.fn() } as unknown as MockRepo;
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        { provide: EDGE_EXTRACTOR, useValue: [] },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: edgeRepoWrite },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(Flow, 'read'), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: { find: jest.fn() } },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn(), query: jest.fn() } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('purgeBySource deletes all edges with the given (org, sourceId)', async () => {
    await service.purgeBySource({ organizationId: 'o1', sourceId: 'flow-1' });
    expect(edgeRepoWrite.delete).toHaveBeenCalledWith({ organizationId: 'o1', sourceId: 'flow-1' });
  });

  it('purgeByTarget without targetType deletes all edges with the given (org, targetId)', async () => {
    await service.purgeByTarget({ organizationId: 'o1', targetId: 'ci-1' });
    expect(edgeRepoWrite.delete).toHaveBeenCalledWith({ organizationId: 'o1', targetId: 'ci-1' });
  });

  it('purgeByTarget with targetType narrows the delete by targetType too', async () => {
    await service.purgeByTarget({ organizationId: 'o1', targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE });
    expect(edgeRepoWrite.delete).toHaveBeenCalledWith({ organizationId: 'o1', targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE });
  });
});

describe('DependencyGraphService event emissions', () => {
  let service: DependencyGraphService;
  let events: { emit: jest.Mock; sendMessage: jest.Mock };
  let edgeRepoWrite: MockRepo;
  let bindingRepo: MockRepo;
  let dataSource: { transaction: jest.Mock };
  let em: { delete: jest.Mock; insert: jest.Mock; query: jest.Mock; find: jest.Mock; findOne: jest.Mock; getRepository: jest.Mock };

  beforeEach(async () => {
    events = { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) };
    em = { delete: jest.fn(), insert: jest.fn(), query: jest.fn(), find: jest.fn().mockResolvedValue([]), findOne: jest.fn(), getRepository: jest.fn(() => ({ find: jest.fn().mockResolvedValue([]) })) };
    dataSource = { transaction: jest.fn(async (cb: (em: EntityManager) => Promise<unknown>) => cb(em as unknown as EntityManager)) };
    edgeRepoWrite = { delete: jest.fn() } as unknown as MockRepo;
    em.findOne.mockResolvedValue({
      flowId: 'flow-1',
      organizationId: 'org-1',
      publishedVersionId: 'pv-1',
      draftVersionId: null,
      publishedVersion: { flowVersionId: 'pv-1', data: { nodes: [{ id: 'v1', type: 'component', data: { componentId: 'x', componentName: 'A', componentVersion: 1, connectorInstanceId: '11111111-1111-1111-1111-111111111111' } }] } },
    });
    bindingRepo = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;

    const connectorExtractor = new FlowConnectorInstanceExtractor();
    const secretRefExtractor = new FlowSecretRefExtractor();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        FlowConnectorInstanceExtractor,
        FlowSecretRefExtractor,
        { provide: EDGE_EXTRACTOR, useExisting: FlowConnectorInstanceExtractor },
        { provide: EDGE_EXTRACTOR, useExisting: FlowSecretRefExtractor },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: edgeRepoWrite },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(Flow, 'read'), useValue: {} },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: bindingRepo },
        { provide: getDataSourceToken(), useValue: dataSource },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    })
      .overrideProvider(EDGE_EXTRACTOR)
      .useValue([connectorExtractor, secretRefExtractor])
      .compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('emits dependency_graph.recomputed with edge deltas after extractEdgesForFlow', async () => {
    // Before-state: one stored edge to instance ci-stale (will be deleted).
    // After: one extracted edge to instance ci-real (the truth).
    em.find.mockResolvedValueOnce([{ targetId: '99999999-9999-9999-9999-999999999999', edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE, sourceVertexId: 'v1' }]);
    await service.extractEdgesForFlow('flow-1', 'org-1');
    expect(events.emit).toHaveBeenCalledWith('dependency_graph.recomputed', {
      flowId: 'flow-1',
      organizationId: 'org-1',
      edgesAdded: 1,
      edgesRemoved: 1,
    });
  });

  it('emits dependency_graph.recomputed with edgesRemoved = before-count when all edges are cleared', async () => {
    // Flow with no nodes → extract produces zero edges → edgesRemoved = before count
    em.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      publishedVersionId: 'pv-1',
      draftVersionId: null,
      publishedVersion: { flowVersionId: 'pv-1', data: { nodes: [] } },
    });
    em.find.mockResolvedValueOnce([{ targetId: '99999999-9999-9999-9999-999999999999', edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE, sourceVertexId: 'v1' }]);
    await service.extractEdgesForFlow('flow-1', 'org-1');
    expect(events.emit).toHaveBeenCalledWith('dependency_graph.recomputed', {
      flowId: 'flow-1',
      organizationId: 'org-1',
      edgesAdded: 0,
      edgesRemoved: 1,
    });
  });
});

describe('DependencyGraphService.resolveNodeNames', () => {
  let service: DependencyGraphService;
  let flowRepoRead: MockRepo;
  let ciRepoRead: MockRepo;
  let srRepoRead: MockRepo;

  beforeEach(async () => {
    flowRepoRead = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    ciRepoRead = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    srRepoRead = { find: jest.fn().mockResolvedValue([]) } as unknown as MockRepo;
    const moduleRef = await Test.createTestingModule({
      providers: [
        DependencyGraphService,
        { provide: EDGE_EXTRACTOR, useValue: [] },
        { provide: getRepositoryToken(FlowDependencyEdge), useValue: { delete: jest.fn() } },
        { provide: getRepositoryToken(FlowDependencyEdge, 'read'), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepoRead },
        { provide: getRepositoryToken(ConnectorInstance, 'read'), useValue: ciRepoRead },
        { provide: getRepositoryToken(SecretRef, 'read'), useValue: srRepoRead },
        { provide: getRepositoryToken(FlowSecretBinding), useValue: { find: jest.fn() } },
        { provide: getDataSourceToken(), useValue: { transaction: jest.fn(), query: jest.fn() } },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn().mockReturnValue(true), sendMessage: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = moduleRef.get(DependencyGraphService);
  });

  it('returns empty map for empty refs array', async () => {
    const result = await service.resolveNodeNames('org-1', []);
    expect(result.size).toBe(0);
    expect(flowRepoRead.find).not.toHaveBeenCalled();
    expect(ciRepoRead.find).not.toHaveBeenCalled();
    expect(srRepoRead.find).not.toHaveBeenCalled();
  });

  it('batches queries by type and returns a map of id → name', async () => {
    flowRepoRead.find.mockResolvedValue([{ flowId: 'flow-1', name: 'My Flow' } as Flow, { flowId: 'flow-2', name: 'Another Flow' } as Flow]);
    ciRepoRead.find.mockResolvedValue([{ connectorInstanceId: 'ci-1', name: 'Slack Prod' } as ConnectorInstance]);
    srRepoRead.find.mockResolvedValue([{ secretRefId: 'sr-1', name: 'API Key' } as SecretRef]);

    const refs = [
      { type: NodeTypeENUM.FLOW, id: 'flow-1' },
      { type: NodeTypeENUM.FLOW, id: 'flow-2' },
      { type: NodeTypeENUM.CONNECTOR_INSTANCE, id: 'ci-1' },
      { type: NodeTypeENUM.SECRET_REF, id: 'sr-1' },
    ];
    const result = await service.resolveNodeNames('org-1', refs);

    const whereOrgOf = (mock: jest.Mock): unknown => {
      const calls = mock.mock.calls as unknown[][];
      const arg = calls[0]?.[0] as { where?: { organizationId?: unknown } } | undefined;
      return arg?.where?.organizationId;
    };
    expect(whereOrgOf(flowRepoRead.find)).toBe('org-1');
    expect(whereOrgOf(ciRepoRead.find)).toBe('org-1');
    expect(whereOrgOf(srRepoRead.find)).toBe('org-1');

    expect(result.get('flow-1')).toBe('My Flow');
    expect(result.get('flow-2')).toBe('Another Flow');
    expect(result.get('ci-1')).toBe('Slack Prod');
    expect(result.get('sr-1')).toBe('API Key');
  });

  it('assigns null for ids not returned by the repo (deleted entities)', async () => {
    flowRepoRead.find.mockResolvedValue([{ flowId: 'flow-1', name: 'Exists' } as Flow]);
    // flow-deleted is requested but the repo returns nothing for it
    const refs = [
      { type: NodeTypeENUM.FLOW, id: 'flow-1' },
      { type: NodeTypeENUM.FLOW, id: 'flow-deleted' },
    ];
    const result = await service.resolveNodeNames('org-1', refs);
    expect(result.get('flow-1')).toBe('Exists');
    expect(result.get('flow-deleted')).toBeNull();
  });
});
