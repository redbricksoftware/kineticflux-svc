import { EdgeKindENUM, NodeTypeENUM, type FlowVersion, type SecretRef } from '@kineticflux/shared-dto';
import { type Repository } from 'typeorm';
import { FlowConnectorInstanceExtractor } from './flowConnectorInstanceExtractor.js';

describe('FlowConnectorInstanceExtractor', () => {
  const subject = new FlowConnectorInstanceExtractor();

  function makeVersion(nodes: unknown[]): FlowVersion {
    return { data: { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } } } as unknown as FlowVersion;
  }

  it('emits one edge per vertex that carries a connectorInstanceId', async () => {
    const v = makeVersion([
      {
        id: 'v1',
        type: 'component',
        data: {
          componentId: 'slack.sendMessage',
          componentName: 'Slack Send',
          componentVersion: 2,
          connectorInstanceId: '11111111-1111-1111-1111-111111111111',
        },
      },
      {
        id: 'v2',
        type: 'component',
        data: {
          componentId: 'http.request',
          componentName: 'HTTP Request',
          componentVersion: 1,
          connectionInstanceId: '22222222-2222-2222-2222-222222222222',
        },
      },
    ]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, { secretRefRepo: undefined as unknown as Repository<SecretRef> });
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({
      targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
      targetId: '11111111-1111-1111-1111-111111111111',
      edgeKind: EdgeKindENUM.FLOW_USES_CONNECTOR_INSTANCE,
      sourceLocation: { vertexId: 'v1', inputName: 'connectorInstanceId', componentName: 'Slack Send', componentVersion: 2 },
    });
    expect(edges[1].sourceLocation).toMatchObject({ vertexId: 'v2', inputName: 'connectionInstanceId' });
  });

  it('knows the connector inputs that have a name of their own (svc-049-01)', async () => {
    const v = makeVersion([{ id: 'db', data: { componentId: 'core.database-query', label: 'Orders', provider: 'postgres', postgresConnection: '11111111-1111-1111-1111-111111111111' } }]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, { secretRefRepo: undefined as unknown as Repository<SecretRef> });
    expect(edges).toMatchObject([{ targetId: '11111111-1111-1111-1111-111111111111', sourceLocation: { vertexId: 'db', inputName: 'postgresConnection', componentName: 'Orders' } }]);
  });

  it('ignores non-uuid connectorInstanceId values', async () => {
    const v = makeVersion([{ id: 'v1', type: 'component', data: { componentId: 'x.y', componentName: 'X', componentVersion: 1, connectorInstanceId: 'not-a-uuid' } }]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, { secretRefRepo: undefined as unknown as Repository<SecretRef> });
    expect(edges).toEqual([]);
  });

  it('emits two edges when the same instance is referenced by two vertices', async () => {
    const v = makeVersion([
      { id: 'a', type: 'component', data: { componentId: 'x', componentName: 'A', componentVersion: 1, connectorInstanceId: '33333333-3333-3333-3333-333333333333' } },
      { id: 'b', type: 'component', data: { componentId: 'x', componentName: 'B', componentVersion: 1, connectorInstanceId: '33333333-3333-3333-3333-333333333333' } },
    ]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, { secretRefRepo: undefined as unknown as Repository<SecretRef> });
    expect(edges).toHaveLength(2);
    expect(edges.map((e) => e.sourceLocation.vertexId).sort()).toEqual(['a', 'b']);
  });

  it('falls back to vertexId for componentName when neither componentName nor label is set', async () => {
    const v = makeVersion([{ id: 'naked-vertex', type: 'component', data: { componentId: 'x.y', connectorInstanceId: '44444444-4444-4444-4444-444444444444' } }]);
    const edges = await subject.extract({ id: 'flow-1', organizationId: 'org-1', currentVersion: v }, { secretRefRepo: undefined as unknown as Repository<SecretRef> });
    expect(edges).toHaveLength(1);
    expect(edges[0].sourceLocation.componentName).toBe('naked-vertex');
  });
});
