import { ForbiddenException } from '@nestjs/common';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Far beyond any graph that somebody wrote; they only make sure that the search ends. */
const MAX_DEPTH = 64;
const MAX_VALUES = 100_000;

/**
 * Every UUID in the settings of the steps, at any depth: a superset of the connections, as the
 * settings alone do not say which UUID is one. None that the run uses may be missing, and what is no
 * connection of the organization is refused later.
 */
function idsInGraph(graph: unknown): Set<string> {
  const ids = new Set<string>();
  const seen = new WeakSet<object>();
  let values = 0;
  const collect = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH || values++ > MAX_VALUES) return;
    if (typeof value === 'string') {
      if (UUID.test(value)) ids.add(value);
    } else if (value !== null && typeof value === 'object') {
      if (seen.has(value)) return;
      seen.add(value);
      for (const [key, child] of Object.entries(value)) if (key !== 'componentId') collect(child, depth + 1);
    }
  };
  const nodes = (graph as { nodes?: Array<{ data?: unknown } | null> } | null)?.nodes;
  for (const node of Array.isArray(nodes) ? nodes : []) collect(node?.data, 0);
  return ids;
}

/** 403, and not 404, so that the answer does not say whether such a connection exists. */
export function assertConnectorsInGraph(graph: unknown, connectorInstanceIds: Iterable<string>): void {
  const used = idsInGraph(graph);
  for (const id of connectorInstanceIds) {
    if (!used.has(id)) throw new ForbiddenException(`ConnectorInstance ${id} is not referenced by the run's flow graph`);
  }
}

/** The connections that svc would read and delete these objects with. */
export function connectorsOfArtifacts(records: ReadonlyArray<{ destination?: unknown; destinationRef?: unknown }>): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    for (const holder of [record.destination, record.destinationRef] as Array<{ connectorInstanceId?: unknown } | null | undefined>) {
      const id = holder?.connectorInstanceId;
      // What is no text matches nothing in the graph, so it is refused.
      if (id !== undefined && id !== null) ids.add(typeof id === 'string' ? id : '(malformed)');
    }
  }
  return ids;
}
