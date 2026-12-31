import { Injectable, OnModuleInit } from '@nestjs/common';
import { RemoteTriggersClientService } from '../../triggers/services/remoteTriggersClient.service.js';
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
  constructor(
    private readonly runtime: TriggerStreamRuntime,
    private readonly remoteTriggers: RemoteTriggersClientService,
  ) {}

  onModuleInit(): void {
    this.runtime.registerStreamFunction('kafka', 'kafka-consume', this.remoteTriggers.createStreamFunction('kafka', 'kafka-consume'));
  }
}
