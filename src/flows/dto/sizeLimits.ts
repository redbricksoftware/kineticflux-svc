export interface FlowSizeLimits {
  maxNodes: number;
  maxEdges: number;
  maxDataBytes: number;
}

/**
 * Parse a size-limit env var. Returns the parsed positive integer, or the
 * provided `fallback` if the value is absent, NaN, or non-positive.
 * Mirrors the NaN-guard used by resolveTrustProxy in httpHardening.ts.
 * (svc-19-F2)
 */
function parseLimit(envVar: string | undefined, fallback: number): number {
  const n = parseInt(envVar ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function getFlowSizeLimits(): FlowSizeLimits {
  return {
    maxNodes: parseLimit(process.env.FLOW_MAX_NODES, 100),
    maxEdges: parseLimit(process.env.FLOW_MAX_EDGES, 200),
    maxDataBytes: parseLimit(process.env.FLOW_MAX_DATA_BYTES, 262144),
  };
}
