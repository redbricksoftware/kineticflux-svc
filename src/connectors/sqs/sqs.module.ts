import { Module } from '@nestjs/common';
import { TriggersModule } from '../../triggers/triggers.module.js';
import { SqsPollProvider } from './sqs-poll.provider.js';

/**
 * Wires the SQS polling trigger into the trigger scheduler.
 *
 * Imports `TriggersModule` (which exports `TriggerPollScheduler`) so
 * `SqsPollProvider` can inject the scheduler and register the SQS poll
 * function at boot time.
 *
 * NOTE: `SqsModule` is registered in `AppModule` directly — NOT inside
 * `ConnectorsModule` — because `TriggersModule` already imports
 * `ConnectorsModule`, and nesting here would create a circular dependency.
 */
@Module({
  imports: [TriggersModule],
  providers: [SqsPollProvider],
})
export class SqsModule {}
