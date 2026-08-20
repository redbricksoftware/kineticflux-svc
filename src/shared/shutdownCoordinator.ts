import { Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import { withTimeout } from './withTimeout.js';

/** Something a shutdown hook can close, registered ahead of time. */
export interface ShutdownCloseable {
  readonly label: string;
  close(): Promise<void>;
}

const GLOBAL_SHUTDOWN_TIMEOUT_MS = 5_000;
const TIMED_OUT = Symbol('shutdown-coordinator-timed-out');

/**
 * SHUTDOWN-DRAIN-HANG, defect 2.
 *
 * Nest runs `beforeApplicationShutdown`/`onApplicationShutdown` MODULE BY
 * MODULE, sequentially — hooks within one module's provider set run
 * concurrently (`Promise.all` internally), but the modules themselves are
 * awaited one at a time (`NestApplicationContext`'s `callBeforeAppShutdownHook`
 * loop). A per-module `beforeApplicationShutdown` bounded at N ms therefore
 * does not cost N ms overall — it costs N ms PER MODULE THAT HAS ONE, summed.
 * Six modules independently register BullMQ queues here (several register the
 * SAME queue name — separate instances — because each module needs its own
 * injectable reference), so six per-module bounds serialized was six times the
 * intended ceiling even after `bullmqShutdownGuard.ts`'s per-item fix.
 *
 * This coordinator collapses that back to ONE bound: every module's guard
 * REGISTERS its queues/workers here instead of closing them itself, and this
 * single `@Global()` provider's own `beforeApplicationShutdown` — one hook, in
 * one module — closes everything registered so far IN PARALLEL
 * (`Promise.allSettled`) under one shared deadline. Registration itself is
 * synchronous and happens at DI-construction time (well before shutdown), so
 * hook-processing order between the registering modules and this coordinator
 * doesn't matter — only that registration completes before shutdown starts,
 * which app boot already guarantees.
 */
@Injectable()
export class ShutdownCoordinator implements BeforeApplicationShutdown {
  private readonly logger = new Logger('ShutdownCoordinator');
  private readonly closeables: ShutdownCloseable[] = [];

  register(closeable: ShutdownCloseable): void {
    this.closeables.push(closeable);
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (this.closeables.length === 0) return;
    const outcome = await withTimeout<'settled' | typeof TIMED_OUT>(
      Promise.allSettled(this.closeables.map((c) => c.close())).then(() => 'settled' as const),
      GLOBAL_SHUTDOWN_TIMEOUT_MS,
      () => TIMED_OUT,
    );
    if (outcome === TIMED_OUT) {
      this.logger.warn(`kf_shutdown_coordinator_timed_out: ${this.closeables.length} registered closeable(s) (${this.closeables.map((c) => c.label).join(', ')}) did not ALL finish within ${GLOBAL_SHUTDOWN_TIMEOUT_MS}ms — continuing shutdown regardless`);
    }
  }
}
