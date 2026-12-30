import type { FlowNode } from '@kineticflux/shared-dto';
import { MANIFEST_BY_ID } from './liveGraph.js';
import { knownSteps, refuseNoVersion, unknownSteps, withVersions } from './stepVersions.js';

const LLM = 'kineticflux.llm';
const LIVE = MANIFEST_BY_ID.get(LLM)!.version;
const step = (id: string, data: unknown): FlowNode => ({ id, type: 'component', position: { x: 0, y: 0 }, data }) as FlowNode;
const versions = (nodes: FlowNode[]) => nodes.map((node) => (node?.data as { componentVersion?: unknown } | undefined)?.componentVersion);

describe('the version of a step that comes without one', () => {
  it('is the live one for a new step, and the default there is the own connection, not a tier', () => {
    expect(versions(withVersions([step('a', { componentId: LLM })]))).toEqual([LIVE]);
    expect(MANIFEST_BY_ID.get(LLM)!.inputs.find(({ name }) => name === 'modelSource')).toMatchObject({ value: 'BYO' });
  });

  it('leaves what has a version, an unknown component, a note and what is no step', () => {
    const nodes = [step('a', { componentId: LLM, componentVersion: 3 }), step('b', { componentId: 'made.up' }), step('c', { text: 'x' }), step('d', undefined), null as unknown as FlowNode];
    expect(withVersions(nodes)).toBe(nodes);
  });

  it('is the stored one for a stored step, or none', () => {
    const known = knownSteps([step('none', { componentId: LLM }), step('odd', { componentId: LLM, componentVersion: '3' }), step('old', { componentId: LLM, componentVersion: 8 }), step('other', { componentId: 'core.delay', componentVersion: 1 })]);
    const sent = ['none', 'odd', 'old', 'other', 'new'].map((id) => step(id, { componentId: LLM }));
    expect(versions(withVersions(sent, known))).toEqual([undefined, undefined, 8, LIVE, LIVE]);
    expect(unknownSteps(sent, known).map(({ id }) => id)).toEqual(['other', 'new']);
  });

  it('changes nothing in what it was given', () => {
    const sent = [step('a', { componentId: LLM })];
    withVersions(sent);
    expect(versions(sent)).toEqual([undefined]);
  });

  it('a stored graph without steps has none', () => {
    expect([knownSteps(undefined), knownSteps('x' as never), knownSteps([null as never])]).toEqual([[], [], []]);
  });

  it.each([0, 1.5, '9', null, -1])('refuses %j', (componentVersion) => {
    expect(() => refuseNoVersion([step('a', { componentId: LLM, componentVersion })])).toThrow('Flow graph invalid');
  });
});
