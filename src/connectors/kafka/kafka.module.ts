import { Module } from '@nestjs/common';
import { TriggersModule } from '../../triggers/triggers.module.js';
import { KafkaPollProvider } from './kafka-poll.provider.js';

/**
 * Wires the Kafka polling trigger into the trigger scheduler.
 *
 * Imports `TriggersModule` (which exports `TriggerPollScheduler`) so
 * `KafkaPollProvider` can inject the scheduler and register the Kafka poll
 * function at boot time.
 *
 * NOTE: `KafkaModule` is registered in `AppModule` directly — NOT inside
 * `ConnectorsModule` — because `TriggersModule` already imports
 * `ConnectorsModule`, and nesting here would create a circular dependency.
 */
@Module({
  imports: [TriggersModule],
  providers: [KafkaPollProvider],
})
export class KafkaModule {}
