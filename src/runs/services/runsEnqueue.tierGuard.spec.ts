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
});
