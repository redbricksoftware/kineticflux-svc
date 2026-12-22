import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { withTimeout } from '../../../shared/withTimeout.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import type { HealthStatus } from '../probes/healthProbe.interface.js';
import { HealthStateService, type EntityState } from './healthState.service.js';

/**
 * Dependencies whose observed failure makes this pod unfit to serve traffic.
 *
 * Deliberately short. The house posture is stay-up-and-degrade: a Vault or
 * token-svc outage disables specific features and must NOT shed the pod, which
 * would take flow CRUD, run history and auth down with it.
 *
 * The other critical dependency, Redis, is not listed here because it is
 * checked first-hand rather than read from polled state — see `check()`.
 */
const CRITICAL_PROBE_IDS = ['postgres-primary'] as const;

/**
 * Whole-call bound on the readiness state read. Below the 3s `commandTimeout`
 * on HEALTH_REDIS so the endpoint answers quickly either way — an orchestrator
 * probe that hangs is indistinguishable from a failing one, but far slower to
 * act on.
 */
export const READINESS_STATE_TIMEOUT_MS = 1_500;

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
  /** Dependencies observed down without which the pod still serves. Never a reason for a 503. */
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
 * Two different kinds of evidence feed the verdict:
 *
 *  - **Redis** is checked FIRST-HAND. Reading the shared probe-state hash is
 *    itself a Redis round-trip, so a failure or timeout there is direct
 *    evidence that this pod cannot reach Redis.
 *  - **Everything else** comes from the last-known probe states the leader pod
 *    writes every 10s. Only an EXPLICIT `down` counts. Missing/`unknown`/stale
 *    entries are reported but never fail readiness — otherwise a stalled health
 *    poller (or the 60s TTL lapsing during a leader handover) would take the
 *    whole fleet out of rotation, which is a far worse failure than the one the
 *    probe is meant to catch.
 */
@Injectable()
export class ReadinessService implements OnApplicationBootstrap {
  private readonly log = new Logger(ReadinessService.name);
  private bootComplete = false;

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

    const read = await withTimeout<StateRead>(
      this.state.readAllStates().then((states) => ({ reachable: true as const, states })),
      READINESS_STATE_TIMEOUT_MS,
      () => UNREACHABLE,
    ).catch(() => UNREACHABLE);

    const known: Record<string, EntityState> = read.reachable ? read.states : {};
    const redisReachable = read.reachable;
    if (!redisReachable) {
      reasons.push('redis is unreachable from this pod');
      this.log.warn(`readiness: event=redis_unreachable timeout_ms=${READINESS_STATE_TIMEOUT_MS} — health state hash could not be read`);
    }

    const degraded: string[] = [];
    const dependencies: Record<string, DependencyReadiness> = {
      redis: {
        status: redisReachable ? 'up' : 'down',
        displayName: 'Redis',
        critical: true,
        lastCheckAt: new Date().toISOString(),
        lastErrorSummary: redisReachable ? null : `health state read exceeded ${READINESS_STATE_TIMEOUT_MS}ms`,
      },
    };

    for (const probe of this.registry.all()) {
      const critical = (CRITICAL_PROBE_IDS as readonly string[]).includes(probe.id);
      const entry = known[probe.id];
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
}
