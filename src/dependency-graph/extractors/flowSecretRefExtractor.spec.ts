import { EdgeKindENUM, NodeTypeENUM, type FlowSecretBinding, type FlowVersion } from '@kineticflux/shared-dto';
import { type Repository } from 'typeorm';
import { FlowSecretRefExtractor } from './flowSecretRefExtractor.js';

describe('FlowSecretRefExtractor', () => {
  const subject = new FlowSecretRefExtractor();
  const fakeRepo = {
    find: jest.fn(),
  };

  beforeEach(() => fakeRepo.find.mockReset());

  function makeVersion(nodes: unknown[]): FlowVersion {
    return { data: { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } } } as unknown as FlowVersion;
  }

  it('emits one edge per FlowSecretBinding row scoped to (orgId, flowId)', async () => {
    fakeRepo.find.mockResolvedValue([
      { secretRefId: 'a1111111-1111-1111-1111-111111111111', nodeId: 'v1', fieldPath: 'data.apiKey' },
      { secretRefId: 'b2222222-2222-2222-2222-222222222222', nodeId: 'v2', fieldPath: 'data.password' },
    ] as Partial<FlowSecretBinding>[]);
    const v = makeVersion([
      { id: 'v1', type: 'component', data: { componentId: 'x', componentName: 'X', componentVersion: 1 } },
      { id: 'v2', type: 'component', data: { componentId: 'y', componentName: 'Y', componentVersion: 3 } },
    ]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, { flowSecretBindingRepo: fakeRepo as unknown as Repository<FlowSecretBinding> });
    expect(fakeRepo.find).toHaveBeenCalledWith({ where: { flowId: 'flow-1', organizationId: 'org-1' } });
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({
      targetType: NodeTypeENUM.SECRET_REF,
      targetId: 'a1111111-1111-1111-1111-111111111111',
      edgeKind: EdgeKindENUM.FLOW_USES_SECRET_REF,
      sourceLocation: { vertexId: 'v1', inputName: 'data.apiKey', componentName: 'X', componentVersion: 1 },
    });
  });

  it('falls back to vertexId for componentName when the vertex is not present in the graph (orphan binding)', async () => {
    fakeRepo.find.mockResolvedValue([{ secretRefId: 'c3333333-3333-3333-3333-333333333333', nodeId: 'orphan', fieldPath: 'data.x' }] as Partial<FlowSecretBinding>[]);
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: makeVersion([]) }, { flowSecretBindingRepo: fakeRepo as unknown as Repository<FlowSecretBinding> });
    expect(edges[0].sourceLocation).toMatchObject({ vertexId: 'orphan', componentName: 'orphan', componentVersion: 1 });
  });

  it('falls back to vertexId for componentName when the vertex is in the graph but has neither componentName nor label', async () => {
    fakeRepo.find.mockResolvedValue([{ secretRefId: 'd4444444-4444-4444-4444-444444444444', nodeId: 'naked', fieldPath: 'data.token' }] as Partial<FlowSecretBinding>[]);
    const v = makeVersion([{ id: 'naked', type: 'component', data: { componentId: 'x' } }]);
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: v }, { flowSecretBindingRepo: fakeRepo as unknown as Repository<FlowSecretBinding> });
    expect(edges[0].sourceLocation.componentName).toBe('naked');
  });
});
