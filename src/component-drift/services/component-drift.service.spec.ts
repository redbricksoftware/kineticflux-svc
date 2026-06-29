import type { Repository } from 'typeorm';
import { ComponentDriftService } from './component-drift.service.js';
import { ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO, type Flow, type FlowVersion } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { NotFoundException } from '@nestjs/common';

interface RepoMocks {
  flowRepo: { findOne: jest.Mock<Promise<Flow | null>, unknown[]> };
  flowVersionRepo: { findOne: jest.Mock<Promise<FlowVersion | null>, unknown[]> };
}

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
    category: ComponentCategoryENUM.DEVELOPER_TOOLS,
    kind: ComponentKindENUM.ACTION,
    version,
    changelog,
    inputs: [],
    outputs: [],
  };
}

function makeRepos(flow: Partial<Flow> | null, flowVersion: Partial<FlowVersion> | null): RepoMocks {
  return {
    flowRepo: { findOne: jest.fn().mockResolvedValue(flow) as RepoMocks['flowRepo']['findOne'] },
    flowVersionRepo: { findOne: jest.fn().mockResolvedValue(flowVersion) as RepoMocks['flowVersionRepo']['findOne'] },
  };
}

const asFlowRepo = (m: RepoMocks['flowRepo']): Repository<Flow> => m as unknown as Repository<Flow>;
const asFlowVersionRepo = (m: RepoMocks['flowVersionRepo']): Repository<FlowVersion> => m as unknown as Repository<FlowVersion>;

describe('ComponentDriftService', () => {
  it('returns empty drift for an up-to-date flow', async () => {
    const manifests: ComponentManifestDTO[] = [manifest('test.x', 1, [])];
    const { flowRepo, flowVersionRepo } = makeRepos(
      { publishedVersionId: FV, draftVersionId: null },
      {
        flowVersionId: FV,
        data: {
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x', componentVersion: 1 } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(asFlowRepo(flowRepo), asFlowVersionRepo(flowVersionRepo), manifests);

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
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x', componentVersion: 1 } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(asFlowRepo(flowRepo), asFlowVersionRepo(flowVersionRepo), manifests);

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
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x' } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(asFlowRepo(flowRepo), asFlowVersionRepo(flowVersionRepo), manifests);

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
          nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'unknown.thing' } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      },
    );
    const svc = new ComponentDriftService(asFlowRepo(flowRepo), asFlowVersionRepo(flowVersionRepo), manifests);

    const out = await svc.computeDrift(ORG, FLOW);
    expect(out.drift).toEqual([]);
  });

  it('throws NotFound when the flow does not exist', async () => {
    const { flowRepo, flowVersionRepo } = makeRepos(null, null);
    const svc = new ComponentDriftService(asFlowRepo(flowRepo), asFlowVersionRepo(flowVersionRepo), []);
    await expect(svc.computeDrift(ORG, FLOW)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('computeReport returns independent draft and published drift', async () => {
    const DV = '00000000-0000-0000-0000-000000000200';
    const PV = '00000000-0000-0000-0000-000000000300';

    const manifests: ComponentManifestDTO[] = [
      manifest('test.x', 2, [{ version: 2, breaking: false, summary: 'additive', releasedAt: '2026-05-15' }]),
    ];

    const draftVersionMock: Partial<FlowVersion> = {
      flowVersionId: DV,
      data: {
        nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x', componentVersion: 2 } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    };

    const publishedVersionMock: Partial<FlowVersion> = {
      flowVersionId: PV,
      data: {
        nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.x', componentVersion: 1 } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    };

    const flowRepoMock = { findOne: jest.fn().mockResolvedValue({ publishedVersionId: PV, draftVersionId: DV }) };
    const flowVersionRepoMock = {
      findOne: jest.fn().mockImplementation(({ where }: { where: { flowVersionId: string } }) => {
        if (where.flowVersionId === DV) return Promise.resolve(draftVersionMock);
        if (where.flowVersionId === PV) return Promise.resolve(publishedVersionMock);
        return Promise.resolve(null);
      }),
    };

    const svc = new ComponentDriftService(
      flowRepoMock as unknown as Repository<Flow>,
      flowVersionRepoMock as unknown as Repository<FlowVersion>,
      manifests,
    );

    const report = await svc.computeReport('org1', 'flow1');
    expect(report.draft.drift).toHaveLength(0);
    expect(report.published.drift).toHaveLength(1);
    expect(report.published.drift[0]?.stampedVersion).toBe(1);
  });
});
