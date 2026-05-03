export interface FlowSizeLimits {
  maxNodes: number;
  maxEdges: number;
  maxDataBytes: number;
}

export function getFlowSizeLimits(): FlowSizeLimits {
  return {
    maxNodes: parseInt(process.env.FLOW_MAX_NODES ?? '100', 10),
    maxEdges: parseInt(process.env.FLOW_MAX_EDGES ?? '200', 10),
    maxDataBytes: parseInt(process.env.FLOW_MAX_DATA_BYTES ?? '262144', 10),
  };
}
