import { ALL_MANIFESTS } from '../../../../catalog/catalog.js';
import { type DropdownInputDTO, type FlowNode, InputTypeENUM } from '@kineticflux/shared-dto';
import { FlowGraphValidator } from '../../../../flows/services/flowGraph.validator.js';
import type { AssistToolContext } from '../../types.js';
import { applySetField } from '../apply-set-field.js';
import { generateFlowTool } from '../generate-flow.tool.js';
import { buildReadinessReport } from '../readiness-report.js';
import { buildSetupChecklist } from '../setup-checklist.js';

/** Inputs whose values or whose use depend on another choice of the step, with the real manifests (svc-015-01, svc-015-02). */
const components = { listManifests: () => ALL_MANIFESTS as never[] };
const LLM = 'kineticflux.llm';
const CREDENTIAL = '3f0c2a4e-6d1b-4c8f-9a57-2e9d1b7c4a10';

const step = (data: Record<string, unknown>): FlowNode => ({ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data });
function set(data: Record<string, unknown>, fieldName: string, value: unknown): unknown {
  const node = step(data);
  applySetField({ nodes: [node], edges: [] }, components, { vertexId: 'v1', fieldName, value });
  return (node.data as Record<string, unknown>)[fieldName];
}

const dependent = ALL_MANIFESTS.flatMap((m) => m.inputs.filter((i): i is DropdownInputDTO => i.type === InputTypeENUM.DROPDOWN && !!i.optionsByDep).map((input) => ({ componentId: m.componentId, input })));

describe('a dropdown whose options depend on another field', () => {
  it.each(dependent.map((d) => [`${d.componentId}.${d.input.name}`, d] as const))('%s takes every option of every choice', (_name, { componentId, input }) => {
    const refused: string[] = [];
    for (const [choice, options] of Object.entries(input.optionsByDep!)) {
      for (const option of options) {
        try {
          set({ componentId, [input.dependsOn![0]]: choice }, input.name, option);
        } catch (e) {
          // eslint-disable-next-line no-restricted-syntax -- an error of this test
          refused.push(`${choice}/${option}: ${(e as Error).message.slice(0, 80)}`);
        }
      }
    }
    expect(refused).toEqual([]);
  });

  it('refuses an option of another choice, and says which choice counts', () => {
    expect(() => set({ componentId: LLM, provider: 'openai' }, 'model', 'claude-opus-5-6')).toThrow(/provider="openai"/);
    expect(() => set({ componentId: LLM }, 'model', 'gpt-6.3-astra')).toThrow(/set "provider" first/);
  });

  it('takes any name where the vendor lists the options, but not an empty one', () => {
    expect(set({ componentId: LLM, provider: 'ollama' }, 'model', 'my-own-model:7b')).toBe('my-own-model:7b');
    expect(() => set({ componentId: LLM, provider: 'ollama' }, 'model', ' ')).toThrow(/expects a name/);
  });

  it('generate_flow takes the fields in any order', async () => {
    const workingFlowData = { nodes: [], edges: [] };
    const ctx = { workingFlowData, services: { components, componentAiMetadata: { resolveForComponent: () => Promise.resolve({ aiSystemPromptNotes: null }) } } } as unknown as AssistToolContext;
    const nodes = [
      { ref: 't', componentId: 'generic.manual_trigger' },
      { ref: 'llm', componentId: LLM, config: { model: 'gpt-6.3-astra', provider: 'openai', modelSource: 'BYO' } },
    ];
    await generateFlowTool.handler({ nodes, edges: [] }, ctx);
    expect((workingFlowData.nodes[1] as FlowNode).data).toMatchObject({ model: 'gpt-6.3-astra', provider: 'openai' });
  });
});

describe('a connection that another choice makes unused', () => {
  const missing = (data: Record<string, unknown>) => buildSetupChecklist({ nodes: [step({ componentId: LLM, ...data })], edges: [] }, components).map((i) => i.missingConnector?.vendor);

  it('is not reported as missing', () => {
    expect(missing({ modelSource: 'BYO', provider: 'openai', openaiCredential: CREDENTIAL })).toEqual([]);
    expect(missing({ modelSource: 'KF_TIER', tier: 'SWIFT' })).toEqual([]);
  });

  it('is reported when it is the one that the step uses, also with a choice left at its default', () => {
    expect(missing({ modelSource: 'BYO', provider: 'openai' })).toEqual(['openai']);
    expect(buildSetupChecklist({ nodes: [step({ componentId: 'core.embedding' })], edges: [] }, components).map((i) => i.missingConnector?.vendor)).toEqual(['openai']);
  });

  it('is not asked for when the choice comes over an edge: only the run knows which one it is (svc-940-01)', () => {
    const nodes = [{ ...step({ componentId: 'generic.manual_trigger' }), id: 'from' }, step({ componentId: 'core.embedding' })];
    const edges = [{ id: 'e', source: 'from', sourceHandle: 'out', target: nodes[1].id, targetHandle: 'provider' }];
    expect(buildSetupChecklist({ nodes, edges }, components)).toEqual([]);
  });

  it('a complete step makes the flow ready', async () => {
    const trigger = { ...step({ componentId: 'generic.manual_trigger' }), id: 't' };
    const llm = step({ componentId: LLM, modelSource: 'BYO', provider: 'openai', model: 'gpt-6.3-astra', openaiCredential: CREDENTIAL, prompt: 'Hi' });
    const graph = { nodes: [trigger, llm], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const errors = await new FlowGraphValidator(ALL_MANIFESTS).validateCompleteness(graph, 'org-1', { find: () => Promise.resolve([]) } as never);
    expect(buildReadinessReport(graph, components, errors)).toMatchObject({ ready: true, setupNeeded: [], issues: [] });
  });
});
