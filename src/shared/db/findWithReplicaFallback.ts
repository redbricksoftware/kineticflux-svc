import { Logger } from '@nestjs/common';
import type { ObjectLiteral, Repository } from 'typeorm';
import { KFMetrics } from '../metrics/kfMetrics.js';

const logger = new Logger('ReplicaFallback');

/**
 * Run a bootstrap lookup against the read replica, falling back to the primary
 * ONCE on a miss.
 *
 * WHY (RES-SVC-12r). Ten `/internal/*` entry points bootstrap from a FlowRun
 * row the runner wrote moments earlier, and they read it from the `'read'`
 * replica. Under replica lag the row is not there yet, so the caller gets a
 * 404 — and a 404 is semantically PERMANENT. A runner that timed out and
 * retried therefore abandons work that is perfectly fine, dropping an artifact
 * batch or a terminal write for a run that exists. `internalRunTerminal`
 * documented this exact hazard and fixed it for itself by reading the primary
 * outright; every sibling kept the replica.
 *
 * The fallback rather than switching to the primary everywhere: a hit on the
 * replica is the overwhelmingly common case and is exactly what the replica is
 * for. Only a miss — rare, and already about to become a 404 — pays for the
 * second query. So the cost lands on the path that was going to be wrong, not
 * on the hot one.
 *
 * The lookup is passed as a callback so each call site keeps its own query
 * shape: several must build a QueryBuilder to attach the `@cross-org:` comment
 * that opts the bootstrap out of MissingOrgFilterGuard, and others use findOne
 * with an explicit column selection. Ten copies of a retry is what this exists
 * to avoid; ten different queries is correct and stays.
 *
 * @param lookup  short, BOUNDED label for logs and the metric attribute — never
 *                an id (ids are unbounded and must not become metric labels).
 */
export async function findWithReplicaFallback<T extends ObjectLiteral>(lookup: string, read: Repository<T>, primary: Repository<T>, find: (repo: Repository<T>) => Promise<T | null>): Promise<T | null> {
  const fromReplica = await find(read);
  if (fromReplica !== null && fromReplica !== undefined) return fromReplica;

  // Single-DB deployments point DB_READ_* at the writer, so both repositories
  // share one connection and the second query would ask the same server the
  // same question. Skip it: there is no lag to lose to, and a genuine miss
  // should not cost two round-trips.
  if (read.manager.connection === primary.manager.connection) return null;

  const fromPrimary = await find(primary);
  if (fromPrimary !== null && fromPrimary !== undefined) {
    // Worth a warn, not a debug: every occurrence is a request that WOULD have
    // been a spurious permanent 404, and a sustained rate means replica lag is
    // exceeding the runner's write→call turnaround.
    logger.warn(`replica miss served from primary — replica lag rescued a bootstrap lookup (${lookup})`, { lookup });
    KFMetrics.internalReplicaLagFallback.add(1, { lookup });
  }
  return fromPrimary;
}
