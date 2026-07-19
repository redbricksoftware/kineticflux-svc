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
  it('excludes publish_flow (it does not mutate the graph)', () => {
    expect(MUTATION_TOOL_NAMES.has(AssistToolNameENUM.PUBLISH_FLOW)).toBe(false);
  });
});
