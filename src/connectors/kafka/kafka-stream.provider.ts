import { Injectable, OnModuleInit } from '@nestjs/common';
import { kafkaStreamFunction } from '@kineticflux/runner/dist/connectors/kafka/index.js';
import { TriggerStreamRuntime } from '../../triggers/services/triggerStreamRuntime.service.js';

/**
 * Registers the Kafka stream function with `TriggerStreamRuntime` at module
 * init. Replaces the retired KafkaPollProvider (RUNNER-PERF-007): Kafka no
 * longer participates in the polling framework — it holds one persistent
 * consumer per enabled trigger per replica instead.
 *
 * Key format: `kafka.kafka-consume` — matches the `vendor.componentName`
 * convention shared with the poll registry.
 */
@Injectable()
export class KafkaStreamProvider implements OnModuleInit {
  constructor(private readonly runtime: TriggerStreamRuntime) {}

  onModuleInit(): void {
    this.runtime.registerStreamFunction('kafka', 'kafka-consume', kafkaStreamFunction);
  }
}
