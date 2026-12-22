/**
 * `TriggerPollScheduler.onApplicationBootstrap` must not be able to hang boot.
 *
 * Found by sweeping every lifecycle hook for unbounded Redis work rather than
 * only for the `.subscribe(` that prompted the sweep. This hook awaits
 * `reconcileRepeatableJobs()`, which awaits BullMQ commands, and BullMQ's
 * connection carries `maxRetriesPerRequest: null` — so against a down Redis
 * `getRepeatableJobs()` NEVER SETTLES. Verified directly: a real BullMQ Queue
 * pointed at a closed port leaves that call pending indefinitely.
 *
 * `onApplicationBootstrap` runs inside `app.init()`, so an unbounded await here
 * means the HTTP port is never bound. The per-call try/catch blocks inside the
 * reconcile do not help: nothing ever rejects, so they are dead code — the same
 * trap as the two XGROUP CREATE hangs (RES-SVC-2) and the rate-limit-alert
 * SUBSCRIBE.
 */
import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { TriggerPollScheduler } from './triggerPollScheduler.service.js';
import type { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TriggerMessageIngest } from './triggerMessageIngest.service.js';
import type { TriggerPollGate } from './triggerPollGate.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';

/** The reconcile's first DB read: a QueryBuilder chain ending in getRawMany. */
function triggersReadStub(): Repository<never> {
  const qb = {
    comment: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue([]),
  };
  return { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<never>;
}

function build(queue: Partial<Queue>): TriggerPollScheduler {
  const empty = {} as unknown as Repository<never>;
  return new TriggerPollScheduler(
    triggersReadStub(),
    empty,
    empty,
    empty,
    queue as Queue<never>,
    {} as unknown as ConnectorInstanceInternalService,
    {} as unknown as KFEventEmitterV2,
    {} as unknown as TriggerMessageIngest,
    {} as unknown as RunsEnqueueService,
    {} as unknown as TriggerPollGate,
  );
}

describe('TriggerPollScheduler — boot cannot hang on Redis', () => {
  let warn: jest.SpyInstance<void, [message: unknown, ...optional: unknown[]]>;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('completes bootstrap even when the BullMQ call never settles', async () => {
    jest.useFakeTimers();
    try {
      // Exactly what a down Redis produces: pending forever, never rejecting.
      const scheduler = build({ getRepeatableJobs: jest.fn().mockReturnValue(new Promise(() => undefined)) });

      let settled = false;
      const boot = scheduler.onApplicationBootstrap().then(() => {
        settled = true;
      });

      // Still waiting a moment before the deadline — proves the test exercises
      // the pending path rather than a fast resolve.
      await jest.advanceTimersByTimeAsync(9_000);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2_000);
      await boot;

      expect(settled).toBe(true);
      const messages = warn.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_poll_reconcile_timed_out'))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reconciles normally, and logs no timeout, when Redis answers', async () => {
    const scheduler = build({ getRepeatableJobs: jest.fn().mockResolvedValue([]) });

    await scheduler.onApplicationBootstrap();

    const messages = warn.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(messages.some((m) => m.includes('kf_poll_reconcile_timed_out'))).toBe(false);
  });
});
