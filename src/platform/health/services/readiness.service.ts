import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';
import { withTimeout } from '../../../shared/withTimeout.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import type { HealthStatus, ProbeResult } from '../probes/healthProbe.interface.js';
import { HealthStateService, type EntityState } from './healthState.service.js';

/**
 * The one dependency without which this pod is unfit to serve traffic.
 *
 * Readiness can only take a pod OUT of rotation, so a dependency belongs here if
 * that helps: nothing works without it, and this pod may be the only one that
 * cannot reach it. The house posture for all others is stay-up-and-degrade: a
 * Vault, token-svc or Redis outage hits all pods alike and disables specific
 * features, and must not take sign-in, flow CRUD and run history down with it.
 * For Redis see ruling D42 (svc-911-01).
 */
const CRITICAL_PROBE_ID = 'postgres-primary';

/** Bound on the Postgres check: a probe that hangs is indistinguishable from a failing one, but far slower to act on. */
export const READINESS_POSTGRES_TIMEOUT_MS = 1_500;

/**
 * Bound on the Redis read. Redis does not decide, so its outage must not make the
 * answer slower than the 1s after which Kubernetes counts a probe as failed
 * (`timeoutSeconds`, default 1): that would take all pods out at once (svc-914-01).
 */
export const READINESS_REDIS_TIMEOUT_MS = 300;

/**
 * Outcome of the probe-state read. "Redis did not answer" has to be
 * distinguishable from an EMPTY state hash, which is the legitimate reading on
 * a pod that booted before the leader's first poll tick.
 */
type StateRead = { reachable: true; states: Record<string, EntityState> } | { reachable: false };

const UNREACHABLE: StateRead = { reachable: false };

export interface DependencyReadiness {
  status: HealthStatus;
  displayName: string;
  /** Whether an observed failure of this dependency makes the pod unready. */
  critical: boolean;
  lastCheckAt: string | null;
  lastErrorSummary: string | null;
}

export interface ReadinessReport {
  status: 'ready' | 'not_ready';
  bootComplete: boolean;
  checkedAt: string;
  /** Why the pod is not ready. Empty when ready. */
  reasons: string[];
  /** What does not work although the pod is ready, or would not if it were. */
  degraded: string[];
  dependencies: Record<string, DependencyReadiness>;
}

/**
 * Backs `GET /health/ready` — the orchestrator's READINESS probe, as distinct
 * from the dependency-free liveness probe on `GET /health`.
 *
 * Without the split there is no way to express "this pod is alive but cannot
 * serve": a pod that boots fine and then 500s every request stays in rotation,
 * while a pod restarting behind a slow dependency gets killed and restarted
 * forever.
 *
 * Two different kinds of evidence feed the report:
 *
 *  - **Postgres and Redis** are checked FIRST-HAND, for this pod: Postgres with
 *    its probe, Redis by reading the shared probe-state hash. Only Postgres
 *    decides. The shared state must not: it says what the ONE polling pod sees,
 *    so a local fault of that pod would take the whole fleet out of rotation.
 *  - **Everything else** comes from those last-known states, which the leader pod
 *    writes every 10s, and is only reported. Missing or stale entries are
 *    `unknown`.
 */
@Injectable()
export class ReadinessService implements OnApplicationBootstrap {
  private readonly log = new Logger(ReadinessService.name);
  private bootComplete = false;
  private postgresProbe: Promise<ProbeResult> | null = null;

  constructor(
    private readonly registry: HealthProbeRegistry,
    private readonly state: HealthStateService,
  ) {}

  /**
   * Fires once every module's `onModuleInit` has completed — immediately before
   * `main.ts` calls `listen()`. Anything that can answer this endpoint at all
   * has therefore normally already booted; the flag earns its place by staying
   * false if a future post-init boot step is added between the two.
   */
  onApplicationBootstrap(): void {
    this.bootComplete = true;
  }

  async check(): Promise<ReadinessReport> {
    const reasons: string[] = [];
    if (!this.bootComplete) reasons.push('boot has not completed');

    const degraded: string[] = [];

    const [read, postgres] = await Promise.all([
      withTimeout<StateRead>(
        this.state.readAllStates().then((states) => ({ reachable: true as const, states })),
        READINESS_REDIS_TIMEOUT_MS,
        () => UNREACHABLE,
      ).catch(() => UNREACHABLE),
      this.checkPostgres(),
    ]);

    const known: Record<string, EntityState> = read.reachable ? read.states : {};
    if (!read.reachable) {
      degraded.push('redis is unreachable from this pod');
      this.log.warn(`readiness: event=redis_unreachable timeout_ms=${READINESS_REDIS_TIMEOUT_MS} — health state hash could not be read`);
    }

    const dependencies: Record<string, DependencyReadiness> = {
      redis: {
        status: read.reachable ? 'up' : 'down',
        displayName: 'Redis',
        critical: false,
        lastCheckAt: new Date().toISOString(),
        lastErrorSummary: read.reachable ? null : `health state read failed or exceeded ${READINESS_REDIS_TIMEOUT_MS}ms`,
      },
    };

    for (const probe of this.registry.all()) {
      const critical = probe.id === CRITICAL_PROBE_ID;
      const entry = critical ? { status: postgres.status, lastCheckAt: new Date().toISOString(), lastErrorSummary: postgres.errorSummary } : known[probe.id];
      const status: HealthStatus = entry?.status ?? 'unknown';
      dependencies[probe.id] = {
        status,
        displayName: probe.displayName,
        critical,
        lastCheckAt: entry?.lastCheckAt ?? null,
        lastErrorSummary: entry?.lastErrorSummary ?? null,
      };
      // Only an observed `down` of a critical one sheds the pod — see the class doc.
      if (status === 'down') {
        (critical ? reasons : degraded).push(`${probe.displayName} is down: ${entry?.lastErrorSummary ?? 'no detail'}`);
      }
    }

    return {
      status: reasons.length === 0 ? 'ready' : 'not_ready',
      bootComplete: this.bootComplete,
      checkedAt: new Date().toISOString(),
      reasons,
      degraded,
      dependencies,
    };
  }

  /** The endpoint is public and the probe has a single connection, so callers at the same time share one query. */
  private checkPostgres(): Promise<ProbeResult> {
    const probe = this.registry.all().find(({ id }) => id === CRITICAL_PROBE_ID);
    if (!probe) return Promise.resolve({ status: 'unknown' });
    this.postgresProbe ??= probe.probe().finally(() => (this.postgresProbe = null));
    return withTimeout<ProbeResult>(this.postgresProbe, READINESS_POSTGRES_TIMEOUT_MS, () => ({ status: 'down', errorSummary: `no answer within ${READINESS_POSTGRES_TIMEOUT_MS}ms` })).catch((err: unknown) => ({
      status: 'down',
      errorSummary: cleanAndCut(err instanceof Error ? err.message : String(err), 200),
    }));
  }
}
