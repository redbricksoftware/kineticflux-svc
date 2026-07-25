import { MUTATION_TOOL_NAMES } from './mutation-tool-names.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

describe('MUTATION_TOOL_NAMES', () => {
  it('includes every graph-mutating tool, including add_trigger and the removal tools', () => {
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.ADD_NODE)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.ADD_EDGE)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.REMOVE_NODE)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.REMOVE_EDGE)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.SET_FIELD_VALUE)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.APPLY_TEMPLATE)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.PROPOSE_FLOW_FIX)).toBe(true);
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.ADD_TRIGGER)).toBe(true);
  });
  // SVC-BUG-176: generate_flow is the largest graph mutation (whole-flow build); it must be
  // in the set so the canvas gets a flow-snapshot SSE after a build and confirm-resume would
  // persist a (future) confirmed generate_flow instead of dropping it.
  it('includes generate_flow (SVC-BUG-176)', () => {
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.GENERATE_FLOW)).toBe(true);
  });
  it('excludes publish_flow (it does not mutate the graph)', () => {
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.PUBLISH_FLOW)).toBe(false);
  });
});
