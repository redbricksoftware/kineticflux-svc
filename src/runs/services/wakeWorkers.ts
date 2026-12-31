import { Logger } from '@nestjs/common';
import type { RunPriorityTierENUM } from '@kineticflux/shared-dto';
import { RUN_WAKE_CHANNEL } from '@kineticflux/shared-dto/run-events/keys';
import type { Redis } from 'ioredis';

const log = new Logger('WakeWorkers');

/**
 * Tells the workers that runs of these tiers are waiting. Nobody waits for it and nothing depends on it: a worker that does
 * not hear of a run finds it when it looks into the database next, which it does every few seconds.
 */
export function wakeWorkers(redis: Pick<Redis, 'publish'>, tiers: Iterable<RunPriorityTierENUM>): void {
  for (const tier of new Set(tiers)) redis.publish(RUN_WAKE_CHANNEL, tier).catch((err: Error) => log.warn(`the workers will find the waiting runs a little later: ${err.message}`));
}
