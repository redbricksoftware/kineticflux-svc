import { Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import { withTimeout } from './withTimeout.js';

/**
 * When a closeable is closed, relative to the HTTP server:
 *  - `consumer` — BEFORE it stops. Workers and stream loops: stop taking on work
 *    and finish what is in flight, while everything they depend on is still up.
 *  - `producer` — AFTER it has drained. Queues: a request still being served must
 *    be able to enqueue.
 */
export type ShutdownPhase = 'consumer' | 'producer';

export interface ShutdownCloseable {
  readonly label: string;
  readonly phase: ShutdownPhase;
  /** Graceful close. May take as long as the work in flight. */
  close(): Promise<void>;
  /** Abandon the graceful close: release whatever it is waiting on. Called only once the shared deadline has passed. Must not block. */
  force(): void;
}

/**
 * One budget for ALL registered closes, across both phases.
 *
 * Sized to let the longest ordinary unit of work finish — an outbound webhook
 * attempt and a token-svc post are each capped at 10s — and to leave the rest of
 * a 30s termination grace period for the HTTP drain (`HTTP_DRAIN_MS`). An outage
 * already under way does not consume it, because closeables force themselves when
 * Redis is not ready; one that starts mid-drain can use all of it.
 */
export const SHUTDOWN_BUDGET_MS = 12_000;

/** Floor for the second phase, so a first phase that used the whole budget cannot leave queues no time to close. */
export const PRODUCER_PHASE_MIN_MS = 1_000;

const TIMED_OUT = Symbol('shutdown-coordinator-timed-out');

/**
 * SHUTDOWN-DRAIN-HANG: closes every BullMQ queue/worker and stream consumer in
 * PARALLEL under one shared deadline.
 *
 * Nest awaits shutdown hooks MODULE BY MODULE, so a bound inside each module's
 * own hook is not a bound on the shutdown — it is a term in a sum. Six modules
 * own queues here, and bounding each separately still took ~56s with Redis down.
 *
 * Modules therefore register instead of closing things themselves. See
 * `bullmqShutdownGuard.ts` for how `@nestjs/bullmq`'s own per-queue shutdown
 * hooks are routed here, and `httpDrainGuard.ts` for the bound on the HTTP drain
 * that runs between the two phases.
 */
@Injectable()
export class ShutdownCoordinator implements BeforeApplicationShutdown {
  private readonly logger = new Logger('ShutdownCoordinator');
  private readonly closeables: ShutdownCloseable[] = [];
  private readonly phases = new Map<ShutdownPhase, Promise<void>>();
  private deadlineAt: number | undefined;

  register(closeable: ShutdownCloseable): void {
    this.closeables.push(closeable);
  }

  /** Nest runs this phase before it stops the HTTP server. */
  beforeApplicationShutdown(): Promise<void> {
    return this.closePhase('consumer');
  }

  /** Closes one phase. Every caller shares the same run, so it is safe to call from any number of hooks. */
  closePhase(phase: ShutdownPhase): Promise<void> {
    let running = this.phases.get(phase);
    if (!running) {
      running = this.runPhase(phase);
      this.phases.set(phase, running);
    }
    return running;
  }

  private async runPhase(phase: ShutdownPhase): Promise<void> {
    this.deadlineAt ??= Date.now() + SHUTDOWN_BUDGET_MS;
    const remainingMs = this.deadlineAt - Date.now();
    const boundMs = phase === 'producer' ? Math.max(remainingMs, PRODUCER_PHASE_MIN_MS) : remainingMs;

    const pending = new Set(this.closeables.filter((c) => c.phase === phase));
    if (pending.size === 0) return;

    const closes = [...pending].map(async (c) => {
      try {
        await c.close();
      } catch (err) {
        this.logger.warn(`kf_shutdown_close_failed: ${c.label}: ${(err as Error).message}`);
      } finally {
        pending.delete(c);
      }
    });

    const outcome = await withTimeout<unknown>(Promise.all(closes), boundMs, () => TIMED_OUT);
    if (outcome !== TIMED_OUT) return;

    this.logger.warn(`kf_shutdown_deadline_exceeded: ${phase} phase — forcing ${pending.size} still open after ${boundMs}ms: ${[...pending].map((c) => c.label).join(', ')}`);
    for (const c of pending) {
      try {
        c.force();
      } catch (err) {
        this.logger.warn(`kf_shutdown_force_failed: ${c.label}: ${(err as Error).message}`);
      }
    }
  }
}
