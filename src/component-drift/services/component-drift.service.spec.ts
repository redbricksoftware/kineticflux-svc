import { ComponentDriftService } from './component-drift.service.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { NotFoundException } from '@nestjs/common';

const ORG = '00000000-0000-0000-0000-000000000001';
const FLOW = '00000000-0000-0000-0000-000000000010';
const FV = '00000000-0000-0000-0000-000000000100';

function manifest(componentId: string, version: number, changelog: ComponentManifestDTO['changelog']): ComponentManifestDTO {
  const [vendor, name] = componentId.split('.');
  return {
    componentId,
    vendor,
    name,
    displayName: name,
    description: '',
    icon: '',
    category: ComponentCategoryENUM.UTIL,
    kind: ComponentKindENUM.ACTION,
    version,
    changelog,
    inputs: [],
    outputs: [],
  };
}

function makeRepos(flow: any, flowVersion: any) {
  return {
    flowRepo: { findOne: jest.fn().mockResolvedValue(flow) },
    flowVersionRepo: { findOne: jest.fn().mockResolvedValue(flowVersion) },
  };
}

describe('ComponentDriftService', () => {
  it('returns empty drift for an up-to-date flow', async () => {
    const manifests: ComponentManifestDTO[] = [manifest('test.x', 1, [])];
    const { flowRepo, flowVersionRepo } = makeRepos(
      { publishedVersionId: FV, draftVersionId: null },
      {
        flowVersionId: FV,
        data: {
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, data: { componentId: 'test.x', componentVersion: 1 } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(flowRepo as any, flowVersionRepo as any, manifests);

    const out = await svc.computeDrift(ORG, FLOW);

    expect(out.drift).toEqual([]);
    expect(out.flowVersionId).toBe(FV);
  });

  it('reports a drift row when stamped < live', async () => {
    const manifests: ComponentManifestDTO[] = [
      manifest('test.x', 3, [
        { version: 2, breaking: false, summary: 'added retries', releasedAt: '2026-05-15' },
        { version: 3, breaking: true, summary: 'renamed endpoint→url', releasedAt: '2026-05-15' },
      ]),
    ];
    const { flowRepo, flowVersionRepo } = makeRepos(
      { publishedVersionId: FV, draftVersionId: null },
      {
        flowVersionId: FV,
        data: {
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, data: { componentId: 'test.x', componentVersion: 1 } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(flowRepo as any, flowVersionRepo as any, manifests);

    const out = await svc.computeDrift(ORG, FLOW);

    expect(out.drift).toHaveLength(1);
    expect(out.drift[0]).toMatchObject({
      vertexId: 'v1',
      componentId: 'test.x',
      stampedVersion: 1,
      liveVersion: 3,
      hasBreaking: true,
    });
    expect(out.drift[0].entries).toHaveLength(2);
  });

  it('treats missing componentVersion as 1', async () => {
    const manifests: ComponentManifestDTO[] = [manifest('test.x', 2, [{ version: 2, breaking: false, summary: 'additive', releasedAt: '2026-05-15' }])];
    const { flowRepo, flowVersionRepo } = makeRepos(
      { publishedVersionId: FV, draftVersionId: null },
      {
        flowVersionId: FV,
        data: {
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, data: { componentId: 'test.x' } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(flowRepo as any, flowVersionRepo as any, manifests);

    const out = await svc.computeDrift(ORG, FLOW);
    expect(out.drift).toHaveLength(1);
    expect(out.drift[0].stampedVersion).toBe(1);
    expect(out.drift[0].hasBreaking).toBe(false);
  });

  it('skips unknown componentIds', async () => {
    const manifests: ComponentManifestDTO[] = [manifest('test.x', 2, [{ version: 2, breaking: false, summary: 'additive', releasedAt: '2026-05-15' }])];
    const { flowRepo, flowVersionRepo } = makeRepos(
      { publishedVersionId: FV, draftVersionId: null },
      {
        flowVersionId: FV,
        data: {
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, data: { componentId: 'unknown.thing' } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(flowRepo as any, flowVersionRepo as any, manifests);

    const out = await svc.computeDrift(ORG, FLOW);
    expect(out.drift).toEqual([]);
  });

  it('throws NotFound when the flow does not exist', async () => {
    const { flowRepo, flowVersionRepo } = makeRepos(null, null);
    const svc = new ComponentDriftService(flowRepo as any, flowVersionRepo as any, []);
    await expect(svc.computeDrift(ORG, FLOW)).rejects.toBeInstanceOf(NotFoundException);
  });
});
