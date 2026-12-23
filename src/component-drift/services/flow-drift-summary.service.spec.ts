import { In, type Repository } from 'typeorm';
import { FlowDriftSummaryService } from './flow-drift-summary.service.js';
import { ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO, type Flow, type FlowVersion } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';

const ORG = '00000000-0000-0000-0000-000000000001';

function manifest(componentId: string, version: number, changelog: ComponentManifestDTO['changelog']): ComponentManifestDTO {
  const [vendor, name] = componentId.split('.');
  return { componentId, vendor, name, displayName: name, description: '', icon: '', category: ComponentCategoryENUM.DEVELOPER_TOOLS, kind: ComponentKindENUM.ACTION, version, changelog, inputs: [], outputs: [] };
}
function node(componentId: string, componentVersion?: number) {
  return { id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: componentVersion === undefined ? { componentId } : { componentId, componentVersion } };
}
function fv(flowVersionId: string, componentId: string, componentVersion: number): Partial<FlowVersion> {
  return { flowVersionId, data: { nodes: [node(componentId, componentVersion)], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } };
}
function fvMulti(flowVersionId: string, comps: Array<[componentId: string, componentVersion: number]>): Partial<FlowVersion> {
  return {
    flowVersionId,
    data: {
      nodes: comps.map(([componentId, componentVersion], i) => ({ ...node(componentId, componentVersion), id: `v${i + 1}` })),
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
  };
}

function make(flows: Array<Partial<Flow>>, versions: Array<Partial<FlowVersion>>, manifests: ComponentManifestDTO[]) {
  const flowFind = jest.fn().mockResolvedValue(flows);
  const versionFind = jest.fn().mockResolvedValue(versions);
  const svc = new FlowDriftSummaryService({ find: flowFind } as unknown as Repository<Flow>, { find: versionFind } as unknown as Repository<FlowVersion>, manifests);
  return { svc, flowFind, versionFind };
}

describe('FlowDriftSummaryService', () => {
  const breakingManifest = manifest('test.x', 3, [
    { version: 2, breaking: false, summary: 'a', releasedAt: '2026-05-15' },
    { version: 3, breaking: true, summary: 'b', releasedAt: '2026-05-15' },
  ]);
  const nonBreakingManifest = manifest('test.y', 2, [{ version: 2, breaking: false, summary: 'a', releasedAt: '2026-05-15' }]);

  it('returns { items: [] } for an org with no flows', async () => {
    const { svc, versionFind } = make([], [], [breakingManifest]);
    const out = await svc.summarizeOrg(ORG);
    expect(out).toEqual({ items: [] });
    expect(versionFind).not.toHaveBeenCalled(); // no versions to load
  });

  it('omits up-to-date flows and reports counts + publishedBreaking for drifted ones', async () => {
    const flows: Array<Partial<Flow>> = [
      { flowId: 'F_CLEAN', publishedVersionId: 'PV_CLEAN', draftVersionId: null },
      { flowId: 'F_DRIFT', publishedVersionId: 'PV_DRIFT', draftVersionId: 'DV_DRIFT' },
    ];
    const versions: Array<Partial<FlowVersion>> = [
      fv('PV_CLEAN', 'test.x', 3), // stamped 3 == live 3 → clean
      fv('PV_DRIFT', 'test.x', 1), // stamped 1 < 3, changelog has breaking → publishedBreaking
      fv('DV_DRIFT', 'test.x', 2), // stamped 2 < 3 → draftCount 1
    ];
    const { svc, flowFind, versionFind } = make(flows, versions, [breakingManifest]);

    const out = await svc.summarizeOrg(ORG);

    expect(out.items).toEqual([{ flowId: 'F_DRIFT', draftCount: 1, publishedCount: 1, publishedBreaking: true }]);
    // Two queries total: one flows.find, one versions.find (no N+1).
    expect(flowFind).toHaveBeenCalledTimes(1);
    expect(versionFind).toHaveBeenCalledTimes(1);
    // versions loaded via a single IN over the distinct version ids.
    expect(versionFind).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG, flowVersionId: In(['PV_CLEAN', 'PV_DRIFT', 'DV_DRIFT']) }) as Record<string, unknown> }));
  });

  it('reports publishedCount 0 and publishedBreaking false when publishedVersionId is null but the draft has drifted', async () => {
    const flows: Array<Partial<Flow>> = [{ flowId: 'F_DRAFTONLY', publishedVersionId: null, draftVersionId: 'DV_ONLY' }];
    const versions: Array<Partial<FlowVersion>> = [
      fv('DV_ONLY', 'test.x', 1), // stamped 1 < 3, breaking changelog present — but only the draft arm
    ];
    const { svc } = make(flows, versions, [breakingManifest]);

    const out = await svc.summarizeOrg(ORG);

    expect(out.items).toEqual([{ flowId: 'F_DRAFTONLY', draftCount: 1, publishedCount: 0, publishedBreaking: false }]);
  });

  it('reports publishedBreaking false for a drifted-but-non-breaking published version', async () => {
    const flows: Array<Partial<Flow>> = [{ flowId: 'F_NONBREAKING', publishedVersionId: 'PV_NONBREAKING', draftVersionId: null }];
    const versions: Array<Partial<FlowVersion>> = [
      fv('PV_NONBREAKING', 'test.y', 1), // stamped 1 < 2, changelog entry at v2 is non-breaking
    ];
    const { svc } = make(flows, versions, [nonBreakingManifest]);

    const out = await svc.summarizeOrg(ORG);

    expect(out.items).toEqual([{ flowId: 'F_NONBREAKING', draftCount: 0, publishedCount: 1, publishedBreaking: false }]);
  });

  it('counts drift across every node in a multi-node graph', async () => {
    const flows: Array<Partial<Flow>> = [{ flowId: 'F_MULTI', publishedVersionId: 'PV_MULTI', draftVersionId: null }];
    const versions: Array<Partial<FlowVersion>> = [
      fvMulti('PV_MULTI', [
        ['test.x', 1], // stamped 1 < 3, breaking
        ['test.y', 1], // stamped 1 < 2, non-breaking
      ]),
    ];
    const { svc } = make(flows, versions, [breakingManifest, nonBreakingManifest]);

    const out = await svc.summarizeOrg(ORG);

    expect(out.items).toEqual([{ flowId: 'F_MULTI', draftCount: 0, publishedCount: 2, publishedBreaking: true }]);
  });

  it('sees every flow of a large organization, a batch of graphs at a time (svc-024-02)', async () => {
    const flows = Array.from({ length: 450 }, (_, i): Partial<Flow> => ({ flowId: `F${i}`, publishedVersionId: `PV${i}`, draftVersionId: null }));
    const { svc, flowFind, versionFind } = make(flows, [], [breakingManifest]);
    versionFind.mockImplementation(({ where }: { where: { flowVersionId: { value: string[] } } }) => Promise.resolve(where.flowVersionId.value.map((id) => fv(id, 'test.x', 1))));

    expect((await svc.summarizeOrg(ORG)).items.map((i) => i.flowId)).toEqual(flows.map((f) => f.flowId));
    expect(flowFind).toHaveBeenCalledWith(expect.not.objectContaining({ take: expect.anything() as number }));
    expect(versionFind.mock.calls.length).toBeGreaterThan(1);
  });
});
