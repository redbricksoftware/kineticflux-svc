import { ASSIST_TOOLS } from './registry.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

describe('ASSIST_TOOLS registry', () => {
  const names = new Set(ASSIST_TOOLS.map((t) => t.name));
  it('registers publish_flow, list_triggers, add_trigger', () => {
    expect(names.has(AssistToolNameENUM.PUBLISH_FLOW)).toBe(true);
    expect(names.has(AssistToolNameENUM.LIST_TRIGGERS)).toBe(true);
    expect(names.has(AssistToolNameENUM.ADD_TRIGGER)).toBe(true);
  });
  it('has no duplicate tool names', () => {
    expect(names.size).toBe(ASSIST_TOOLS.length);
  });
  it('every flow-surface tool declares requiredPermissions', () => {
    for (const t of ASSIST_TOOLS) {
      expect(t.requiredPermissions).toBeDefined();
    }
  });
});
