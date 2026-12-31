import type { FlowGraph } from '@kineticflux/shared-dto';
import type { StepUpgrade } from '@kineticflux/shared-dto/upgrade';
import { MANIFEST_BY_ID } from '../../flows/liveGraph.js';
import { parseStepKey, prepareRun, requiredSteps, stepKey } from './preparedRun.js';

const http = MANIFEST_BY_ID.get('kineticflux.http_request')!;
const node = (id: string, componentId: string, componentVersion?: number, data: object = {}) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...(componentVersion === undefined ? {} : { componentVersion }), ...data } });
const graph = (nodes: object[], edges: object[] = []): FlowGraph => ({ nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } }) as unknown as FlowGraph;
/** A deal of Pipedrive had its amount as a text up to version 3. */
const oldDeal = node('deal', 'pipedrive.pipedrive_create_deal', 3, { title: 'x', value: '1000', currency: 'EUR' });
const dealVersion = MANIFEST_BY_ID.get('pipedrive.pipedrive_create_deal')!.version;

describe('prepareRun', () => {
  it('has nothing to report for a graph of live versions, and names each step once', () => {
    expect(prepareRun(graph([node('a', http.componentId, http.version), node('b', http.componentId, http.version)]), null)).toEqual({ preparedGraph: null, steps: [`${http.componentId}@${http.version}`] });
  });

  it('moves an old step, and leaves the graph as it was saved', () => {
    const saved = graph([oldDeal]);
    const { preparedGraph, steps } = prepareRun(saved, null);
    expect(saved.nodes[0].data).toMatchObject({ componentVersion: 3 });
    expect(preparedGraph?.graph.nodes[0].data).toMatchObject({ componentVersion: dealVersion });
    expect(preparedGraph?.steps).toMatchObject([{ nodeId: 'deal', status: 'upgraded', from: 3, to: dealVersion }]);
    expect(steps).toEqual([`pipedrive.pipedrive_create_deal@${dealVersion}`]);
  });

  it('takes only the steps that lead to the target', () => {
    const saved = graph([node('a', http.componentId, http.version), node('b', http.componentId, http.version), oldDeal], [{ id: 'e', source: 'a', target: 'b' }]);
    expect(prepareRun(saved, 'b')).toEqual({ preparedGraph: null, steps: [`${http.componentId}@${http.version}`] });
  });

  it('asks for a newer version than this server knows, and says so', () => {
    const { preparedGraph, steps } = prepareRun(graph([node('a', http.componentId, http.version + 1)]), null);
    expect(preparedGraph?.steps).toMatchObject([{ nodeId: 'a', status: 'newer', from: http.version + 1, to: http.version }]);
    expect(steps).toEqual([`${http.componentId}@${http.version + 1}`]);
  });

  it.each(['decide', 'review', 'failed'] as const)('leaves out a step that ends as "%s", so that some worker ends the run with the reason', (status) => {
    const verdict = { nodeId: 's', componentId: http.componentId, from: 1, to: http.version, status, changes: [], questions: [], releases: [] } as unknown as StepUpgrade;
    const other = node('deal', 'pipedrive.pipedrive_create_deal', dealVersion);
    expect(requiredSteps(graph([node('s', http.componentId, 1), other]), [verdict])).toEqual([{ nodeId: 'deal', componentId: 'pipedrive.pipedrive_create_deal', version: dealVersion }]);
  });

  it('asks for the tools of a toolset, too', () => {
    const toolset = MANIFEST_BY_ID.get('kineticflux.connector_toolset')!;
    const tool = MANIFEST_BY_ID.get('pipedrive.pipedrive_create_deal')!;
    const { steps } = prepareRun(graph([node('t', toolset.componentId, toolset.version, { vendor: 'pipedrive', actions: [{ componentName: 'pipedrive_create_deal' }, { componentName: 'none' }] })]), null);
    expect(steps.sort()).toEqual([stepKey(toolset), stepKey(tool)].sort());
  });

  it('leaves a component that is not in the catalog to the worker, which says so in the run', () => {
    expect(prepareRun(graph([node('x', 'nobody.knows', 1), { id: 'n', type: 'note', data: {} }]), null)).toEqual({ preparedGraph: null, steps: [] });
  });

  it.each([{}, { nodes: null }])('takes a broken graph as it is: %j', (broken) => {
    expect(prepareRun(broken as unknown as FlowGraph, null)).toEqual({ preparedGraph: null, steps: [] });
  });

  it('reads a key back', () => {
    expect(parseStepKey('a@b.c@12')).toEqual({ componentId: 'a@b.c', version: 12 });
  });
});
