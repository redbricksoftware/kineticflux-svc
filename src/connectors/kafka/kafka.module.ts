import { Module } from '@nestjs/common';
import { TriggersModule } from '../../triggers/triggers.module.js';
import { KafkaStreamProvider } from './kafka-stream.provider.js';

/**
 * Wires the Kafka streaming trigger into the trigger stream runtime.
 *
 * Imports `TriggersModule` (which exports `TriggerStreamRuntime`) so
 * `KafkaStreamProvider` can inject the runtime and register the Kafka stream
 * function at boot time.
 *
 * NOTE: `KafkaModule` is registered in `AppModule` directly — NOT inside
 * `ConnectorsModule` — because `TriggersModule` already imports
 * `ConnectorsModule`, and nesting here would create a circular dependency.
 */
@Module({
  imports: [TriggersModule],
  providers: [KafkaStreamProvider],
})
export class KafkaModule {}
