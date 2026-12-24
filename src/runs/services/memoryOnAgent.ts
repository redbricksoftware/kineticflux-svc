import { COMPONENT_NODE_TYPE, type FlowGraph } from '@kineticflux/shared-dto';

const MEMORY_COMPONENT_ID = 'kineticflux.memory';

/**
 * The Memory step that keeps a graph from running on an agent of the customer, or null. The
 * conversations are kept in the cloud, and an agent cannot reach them yet. (D77, runner-003-08)
 */
export function memoryOnAgent(executionTargetAgentId: string | null | undefined, data: FlowGraph): { code: 'MEMORY_ON_PREM_AGENT'; nodeId: string; message: string } | null {
  const step = executionTargetAgentId ? data.nodes?.find((n) => n.type === COMPONENT_NODE_TYPE && n.data?.['componentId'] === MEMORY_COMPONENT_ID) : undefined;
  if (!step) return null;
  return { code: 'MEMORY_ON_PREM_AGENT', nodeId: step.id, message: `The Memory step "${step.id}" works in the cloud only, and this flow runs on an on-prem agent. Remove the step, or run the flow in the cloud.` };
}
