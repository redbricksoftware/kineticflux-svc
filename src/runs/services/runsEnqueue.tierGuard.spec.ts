import { graphHasKfTierLlmVertex } from './runsEnqueue.service.js';

const llmNode = (modelSource: string) => ({ type: 'component', data: { componentId: 'kineticflux.llm', modelSource } });
describe('graphHasKfTierLlmVertex', () => {
  it('detects a KF-tier llm vertex', () => {
    expect(graphHasKfTierLlmVertex({ nodes: [llmNode('KF_TIER')] } as never)).toBe(true);
  });
  it('ignores a BYO llm vertex', () => {
    expect(graphHasKfTierLlmVertex({ nodes: [llmNode('BYO')] } as never)).toBe(false);
  });
  it('ignores non-llm nodes', () => {
    expect(graphHasKfTierLlmVertex({ nodes: [{ type: 'component', data: { componentId: 'http_request' } }] } as never)).toBe(false);
  });

  // runsenq-1: the kineticflux.llm manifest ships modelSource default = KF_TIER,
  // filled by applyDefaultInputs at runtime and NOT persisted into node.data — so
  // a default-configured KF-tier vertex (the common case) and any legacy vertex
  // saved before the field existed carry NO modelSource key, yet are effectively
  // KF-tier and must trip the guard. (Mutation check: reverting the guard to match
  // only the persisted literal turns this RED.)
  it('treats an llm vertex with NO modelSource key as KF-tier (manifest default), catching default-configured / legacy vertices', () => {
    expect(graphHasKfTierLlmVertex({ nodes: [{ type: 'component', data: { componentId: 'kineticflux.llm' } }] } as never)).toBe(true);
  });

  it('still ignores a BYO llm vertex that carries no other keys (explicit modelSource wins over the default)', () => {
    expect(graphHasKfTierLlmVertex({ nodes: [{ type: 'component', data: { componentId: 'kineticflux.llm', modelSource: 'BYO' } }] } as never)).toBe(false);
  });

  // The run moves an older step to the live version first (D122): one with an own provider goes on with it.
  it('ignores a step of version 2 with a connection of its own, which the run moves to BYO', () => {
    const data = { componentId: 'kineticflux.llm', componentVersion: 2, provider: 'openai', model: 'gpt-6.1-terra', openaiCredential: '11111111-1111-4111-8111-111111111111' };
    expect(graphHasKfTierLlmVertex({ nodes: [{ id: 'llm', type: 'component', data }], edges: [] } as never)).toBe(false);
  });
});
