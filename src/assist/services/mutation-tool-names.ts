import { AssistToolNameENUM } from '@kineticflux/shared-dto';

// Tools whose successful execution mutates `workingFlowData`. After each one
// returns, AssistService emits a `flow-snapshot` SSE event so the canvas reflects
// the change immediately, and the suspend/confirmation-resume paths persist the
// draft. publish_flow is intentionally absent — it promotes the draft but does not
// change nodes/edges.
export const MUTATION_TOOL_NAMES: ReadonlySet<AssistToolNameENUM> = new Set([
  AssistToolNameENUM.ADD_NODE,
  AssistToolNameENUM.ADD_EDGE,
  AssistToolNameENUM.REMOVE_NODE,
  AssistToolNameENUM.REMOVE_EDGE,
  AssistToolNameENUM.SET_FIELD_VALUE,
  AssistToolNameENUM.APPLY_TEMPLATE,
  AssistToolNameENUM.PROPOSE_FLOW_FIX,
  AssistToolNameENUM.ADD_TRIGGER,
]);
