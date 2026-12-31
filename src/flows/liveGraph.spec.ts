import type { FlowGraph } from '@kineticflux/shared-dto';
import type { StepUpgrade } from '@kineticflux/shared-dto/upgrade';
import type { EntityManager } from 'typeorm';
import { CONNECTION, SAVED_STEPS, type SavedStep } from '../../test-support/savedSteps.js';
import { liveGraph, MANIFEST_BY_ID, openUpgrades } from './liveGraph.js';
import { FlowGraphValidator } from './services/flowGraph.validator.js';

const position = { x: 0, y: 0 };
/** The saved step, with a wire from a trigger into each input that had one. */
const graphOf = ({ componentId, from, values, wired = {} }: SavedStep): FlowGraph => ({
  nodes: [
    { id: 'src', type: 'component', position, data: { componentId: 'generic.webhook_trigger', componentVersion: MANIFEST_BY_ID.get('generic.webhook_trigger')!.version } },
    { id: 'step', type: 'component', position, data: { componentId, componentVersion: from, ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) } },
  ],
  edges: Object.keys(wired).map((input) => ({ id: input, source: 'src', sourceHandle: input, target: 'step', targetHandle: input })),
});
const stepOf = (graph: FlowGraph) => graph.nodes.find(({ id }) => id === 'step')!.data;
const em = { find: () => Promise.resolve([{ secretRefId: CONNECTION, isActive: true }]) } as unknown as EntityManager;

describe('liveGraph', () => {
  const cases = SAVED_STEPS.map((step) => [`${step.componentId} ${step.from}: ${step.name}`, step] as const);

  it.each(cases)('%s', async (_name, saved) => {
    const stored = graphOf(saved);
    const before = structuredClone(stored);
    const first = liveGraph(stored);
    expect(first.steps.map(({ status }) => status)).toEqual(saved.status === 'current' ? [] : [saved.status]);
    expect(stored).toEqual(before);
    if (saved.status !== 'upgraded') expect(stepOf(first.graph)).toEqual(stepOf(stored));
    if (saved.status === 'current' || (saved.status !== 'upgraded' && !saved.asks)) return;

    const { graph, steps } = saved.asks ? liveGraph(stored, { decisions: { step: { [saved.asks.input]: saved.asks.answer } } }) : first;
    expect(steps.map(({ status }) => status)).toEqual(['upgraded']);
    const own = Object.entries(saved.asks?.gets ?? saved.gets ?? {}).filter(([name]) => !(name in (saved.wired ?? {})) && !String(saved.values[name]).includes('{{'));
    // What `build` gets by a default is not in the step.
    for (const [name, value] of own) if (name in stepOf(graph) || value === undefined) expect([name, stepOf(graph)[name]]).toEqual([name, value === 'resolved' ? CONNECTION : value]);
    expect(stepOf(graph).componentVersion).toBe(MANIFEST_BY_ID.get(saved.componentId)!.version);
    const errors = await new FlowGraphValidator().validate(graph, '11111111-1111-4111-8111-111111111111', em);
    // The wires and expressions name outputs of the runner's own first step, which no real component has.
    expect(errors.filter((error) => error.code !== 'TEMPLATE_UNKNOWN_PATH' && !('edgeId' in error))).toEqual([]);
  });

  it('leaves a graph alone that has no lists, which others refuse', () => {
    const broken = { nodes: 'x' } as unknown as FlowGraph;
    expect(liveGraph(broken)).toEqual({ graph: broken, steps: [] });
  });
});

describe('openUpgrades', () => {
  const step = (status: StepUpgrade['status']): StepUpgrade => ({
    nodeId: 'n',
    componentId: 'bigcommerce.create_product',
    from: 1,
    to: 3,
    status,
    changes: [{ kind: 'changed', input: 'weight', old: 'Hunter2', new: 'Hunter2' }],
    outputs: [],
    paths: [],
    faults: [],
    entries: [],
    questions: [{ input: 'price', about: 'value', reason: 'It may be cents.', old: 'Hunter2', proposed: 'Hunter2' }],
  });

  it('names the steps that stop a run, without their values', () => {
    const open = openUpgrades((['upgraded', 'review', 'unstamped', 'decide', 'failed', 'newer'] as const).map(step));
    expect(open.map(({ code, status }) => [code, status])).toEqual([
      ['COMPONENT_UPGRADE', 'review'],
      ['COMPONENT_UPGRADE', 'decide'],
      ['COMPONENT_UPGRADE', 'failed'],
      ['COMPONENT_UPGRADE', 'newer'],
    ]);
    expect(open[0]).toMatchObject({ nodeId: 'n', from: 1, to: 3, questions: [{ input: 'price', reason: 'It may be cents.' }] });
    expect(JSON.stringify(open)).not.toContain('Hunter2');
  });
});
