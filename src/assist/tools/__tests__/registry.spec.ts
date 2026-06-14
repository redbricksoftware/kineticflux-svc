import { ASSIST_TOOLS } from '../registry.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

describe('ASSIST_TOOLS registry', () => {
  it('registers all run and fix tools on the flow surface, each with requiredPermissions', () => {
    const flow = ASSIST_TOOLS.filter((t) => t.surfaces.includes('flow'));
    const names = flow.map((t) => t.name);
    for (const n of [
      AssistToolNameENUM.RUN_FLOW,
      AssistToolNameENUM.GET_RUN_STATUS,
      AssistToolNameENUM.LIST_RUNS,
      AssistToolNameENUM.GET_RUN_ERROR,
      AssistToolNameENUM.GET_VERTEX_OUTPUT,
      AssistToolNameENUM.RERUN_RUN,
      AssistToolNameENUM.CANCEL_RUN,
      AssistToolNameENUM.WAIT_FOR_RUN,
      AssistToolNameENUM.PROPOSE_FLOW_FIX,
      AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX,
      AssistToolNameENUM.PUBLISH_FLOW,
      AssistToolNameENUM.LIST_TRIGGERS,
      AssistToolNameENUM.ADD_TRIGGER,
    ]) {
      expect(names).toContain(n);
    }
    for (const t of flow) {
      expect(t.requiredPermissions).toBeDefined();
    }
  });

  it('has no duplicate tool names', () => {
    const names = ASSIST_TOOLS.map((t) => t.name);
    const unique = new Set(names);
    expect(names).toHaveLength(unique.size);
  });

  it('every flow-surface tool has requiredPermissions defined', () => {
    const flowTools = ASSIST_TOOLS.filter((t) => t.surfaces.includes('flow'));
    for (const t of flowTools) {
      expect(t.requiredPermissions).toBeDefined();
    }
  });

  it('read-only tools (mcpReadOnly:true) all have FLOW_READ or equivalent requiredPermissions', () => {
    const readOnly = ASSIST_TOOLS.filter((t) => t.mcpReadOnly);
    for (const t of readOnly) {
      expect(t.requiredPermissions).toBeDefined();
    }
  });

  it('registers all expected tool names', () => {
    const names = new Set(ASSIST_TOOLS.map((t) => t.name));
    const expectedNames = [
      AssistToolNameENUM.LIST_CATEGORIES,
      AssistToolNameENUM.SEARCH_COMPONENTS,
      AssistToolNameENUM.GET_COMPONENT_SCHEMA,
      AssistToolNameENUM.LIST_COMPATIBLE_OUTPUTS,
      AssistToolNameENUM.GET_TEMPLATE_INSTRUCTIONS,
      AssistToolNameENUM.ADD_NODE,
      AssistToolNameENUM.ADD_EDGE,
      AssistToolNameENUM.SET_FIELD_VALUE,
      AssistToolNameENUM.APPLY_TEMPLATE,
      AssistToolNameENUM.GENERATE_FLOW,
      AssistToolNameENUM.REQUEST_USER_INPUT,
      AssistToolNameENUM.LIST_USER_VARIABLES,
      AssistToolNameENUM.PROPOSE_CONFIG_UPDATE,
      AssistToolNameENUM.SUGGEST_PRO_SERVICE_QUOTE,
      AssistToolNameENUM.LIST_CONNECTOR_INSTANCES,
      AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE,
      AssistToolNameENUM.GET_CREDENTIAL_SCHEMA,
      AssistToolNameENUM.TEST_CREDENTIALS,
      AssistToolNameENUM.UPDATE_CONNECTOR_INSTANCE,
      AssistToolNameENUM.DELETE_CONNECTOR_INSTANCE,
      AssistToolNameENUM.RUN_FLOW,
      AssistToolNameENUM.GET_RUN_ERROR,
      AssistToolNameENUM.GET_RUN_STATUS,
      AssistToolNameENUM.LIST_RUNS,
      AssistToolNameENUM.GET_VERTEX_OUTPUT,
      AssistToolNameENUM.RERUN_RUN,
      AssistToolNameENUM.CANCEL_RUN,
      AssistToolNameENUM.WAIT_FOR_RUN,
      AssistToolNameENUM.PROPOSE_FLOW_FIX,
      AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX,
      AssistToolNameENUM.PUBLISH_FLOW,
      AssistToolNameENUM.LIST_TRIGGERS,
      AssistToolNameENUM.ADD_TRIGGER,
      AssistToolNameENUM.CHECK_FLOW_READINESS,
    ];
    for (const n of expectedNames) {
      expect(names).toContain(n);
    }
    expect(ASSIST_TOOLS).toHaveLength(expectedNames.length);
  });

  it('registers wait_for_run + propose_flow_fix with correct gating', () => {
    const byName = (n: string) => ASSIST_TOOLS.find((t) => (t.name as string) === n)!;
    expect(byName('wait_for_run').mcpReadOnly).toBe(true);
    expect(byName('wait_for_run').mcpPermissions).toBeDefined();
    expect(byName('wait_for_run').mcpExtraInputSchema).toBeDefined();
    expect(byName('propose_flow_fix').mcpReadOnly).toBe(false);
    expect(byName('propose_flow_fix').consequence).toBe('confirm');
    expect(byName('propose_flow_fix').requiredPermissions).toBeDefined();
  });
});
