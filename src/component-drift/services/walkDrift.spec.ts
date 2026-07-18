import { walkDrift } from './walkDrift.js';
import { ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';

function manifest(componentId: string, version: number, changelog: ComponentManifestDTO['changelog']): ComponentManifestDTO {
  const [vendor, name] = componentId.split('.');
  return { componentId, vendor, name, displayName: name, description: '', icon: '', category: ComponentCategoryENUM.DEVELOPER_TOOLS, kind: ComponentKindENUM.ACTION, version, changelog, inputs: [], outputs: [] };
}
function graph(nodes: FlowGraph['nodes']): FlowGraph {
  return { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
}

describe('walkDrift', () => {
  it('returns empty for undefined graph', () => {
    expect(walkDrift(undefined, new Map())).toEqual([]);
  });

  it('reports a breaking drift row when stamped < live', () => {
    const byId = new Map([
      [
        'test.x',
        manifest('test.x', 3, [
          { version: 2, breaking: false, summary: 'retries', releasedAt: '2026-05-15' },
          { version: 3, breaking: true, summary: 'renamed', releasedAt: '2026-05-15' },
        ]),
      ],
    ]);
    const rows = walkDrift(graph([{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x', componentVersion: 1 } }]), byId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ vertexId: 'v1', componentId: 'test.x', stampedVersion: 1, liveVersion: 3, hasBreaking: true });
    expect(rows[0].entries).toHaveLength(2);
  });

  it('treats missing componentVersion as 1 and skips unknown ids and up-to-date nodes', () => {
    const byId = new Map([['test.x', manifest('test.x', 2, [{ version: 2, breaking: false, summary: 'add', releasedAt: '2026-05-15' }])]]);
    const rows = walkDrift(
      graph([
        { id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x' } }, // missing → 1 < 2 → drift
        { id: 'v2', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'unknown.thing' } }, // unknown → skip
        { id: 'v3', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x', componentVersion: 2 } }, // up-to-date → skip
      ]),
      byId,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ vertexId: 'v1', stampedVersion: 1, hasBreaking: false });
  });
});
