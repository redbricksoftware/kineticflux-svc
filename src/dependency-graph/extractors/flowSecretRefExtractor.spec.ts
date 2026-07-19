import { EdgeKindENUM, NodeTypeENUM, type SecretRef, type FlowVersion } from '@kineticflux/shared-dto';
import { type Repository } from 'typeorm';
import { FlowSecretRefExtractor } from './flowSecretRefExtractor.js';

/**
 * SVC-BUG-289: the extractor now derives edges from the PUBLISHED graph node
 * data and confirms candidate UUIDs against this org's SecretRef table — it no
 * longer reads the draft-tracked FlowSecretBinding table.
 */
describe('FlowSecretRefExtractor', () => {
  const subject = new FlowSecretRefExtractor();
  const secretRefRepo = { find: jest.fn() };

  beforeEach(() => secretRefRepo.find.mockReset());

  function makeVersion(nodes: unknown[]): FlowVersion {
    return { data: { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } } } as unknown as FlowVersion;
  }

  function ctx() {
    return { secretRefRepo: secretRefRepo as unknown as Repository<SecretRef> };
  }

  const S1 = 'a1111111-1111-1111-1111-111111111111';
  const S2 = 'b2222222-2222-2222-2222-222222222222';
  const CI = 'c3333333-3333-3333-3333-333333333333'; // a UUID that is NOT a secret (e.g. connectorInstanceId)

  it('emits one edge per published-graph field whose UUID confirms as an org SecretRef', async () => {
    secretRefRepo.find.mockResolvedValue([{ secretRefId: S1 }, { secretRefId: S2 }]);
    const v = makeVersion([
      { id: 'v1', type: 'component', data: { componentId: 'x', componentName: 'X', componentVersion: 1, apiKey: S1 } },
      { id: 'v2', type: 'component', data: { componentId: 'y', componentName: 'Y', componentVersion: 3, password: S2 } },
    ]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, ctx());
    // Confirmation query is org-scoped.
    expect(secretRefRepo.find).toHaveBeenCalledTimes(1);
    const findCalls = secretRefRepo.find.mock.calls as unknown as Array<[{ where: { organizationId: string } }]>;
    expect(findCalls[0][0].where.organizationId).toBe('org-1');
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({
      targetType: NodeTypeENUM.SECRET_REF,
      targetId: S1,
      edgeKind: EdgeKindENUM.FLOW_USES_SECRET_REF,
      sourceLocation: { vertexId: 'v1', inputName: 'data.apiKey', componentName: 'X', componentVersion: 1 },
    });
  });

  it('ignores UUID fields that are NOT secret refs in this org (connector ids, foreign/unknown UUIDs)', async () => {
    // Only S1 is confirmed; CI is a UUID field but not in the SecretRef table.
    secretRefRepo.find.mockResolvedValue([{ secretRefId: S1 }]);
    const v = makeVersion([{ id: 'v1', type: 'component', data: { componentId: 'x', connectorInstanceId: CI, apiKey: S1 } }]);
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: v }, ctx());
    expect(edges).toHaveLength(1);
    expect(edges[0].targetId).toBe(S1);
  });

  it('short-circuits without querying when the published graph has no UUID-shaped fields', async () => {
    const v = makeVersion([{ id: 'v1', type: 'component', data: { componentId: 'x', name: 'plain-string' } }]);
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: v }, ctx());
    expect(secretRefRepo.find).not.toHaveBeenCalled();
    expect(edges).toHaveLength(0);
  });

  it('returns no edges for an empty published graph', async () => {
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: makeVersion([]) }, ctx());
    expect(secretRefRepo.find).not.toHaveBeenCalled();
    expect(edges).toHaveLength(0);
  });

  it('falls back to vertexId for componentName when the node has neither componentName nor label', async () => {
    secretRefRepo.find.mockResolvedValue([{ secretRefId: S1 }]);
    const v = makeVersion([{ id: 'naked', type: 'component', data: { componentId: 'x', token: S1 } }]);
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: v }, ctx());
    expect(edges[0].sourceLocation).toMatchObject({ vertexId: 'naked', componentName: 'naked', componentVersion: 1 });
  });

  it('BUG-290: a node referencing the same secret in two fields yields exactly ONE edge (no duplicate identity)', async () => {
    secretRefRepo.find.mockResolvedValue([{ secretRefId: S1 }]);
    const v = makeVersion([{ id: 'v1', type: 'component', data: { componentId: 'x', apiToken: S1, apiSecret: S1 } }]);
    const edges = await subject.extract({ id: 'f', organizationId: 'o', currentVersion: v }, ctx());
    expect(edges).toHaveLength(1);
    expect(edges[0].targetId).toBe(S1);
    expect(edges[0].sourceLocation.vertexId).toBe('v1');
  });
});
