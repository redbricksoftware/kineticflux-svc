import { Module } from '@nestjs/common';
import { TriggersModule } from '../../triggers/triggers.module.js';
import { PubSubPollProvider } from './pubsub-poll.provider.js';

/**
 * Wires the Pub/Sub polling trigger into the trigger scheduler.
 *
 * Imports `TriggersModule` (which exports `TriggerPollScheduler`) so
 * `PubSubPollProvider` can inject the scheduler and register the Pub/Sub poll
 * function at boot time.
 *
 * NOTE: `PubSubModule` is registered in `AppModule` directly — NOT inside
 * `ConnectorsModule` — because `TriggersModule` already imports
 * `ConnectorsModule`, and nesting here would create a circular dependency.
 */
@Module({
  imports: [TriggersModule],
  providers: [PubSubPollProvider],
})
export class PubSubModule {}
