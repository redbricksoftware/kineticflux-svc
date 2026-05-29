import { Injectable, OnModuleInit } from '@nestjs/common';
import { kafkaPollFunction } from '@kineticflux/runner/dist/connectors/kafka/index.js';
import { TriggerPollScheduler } from '../../triggers/services/triggerPollScheduler.service.js';

/**
 * Registers the Kafka poll function with `TriggerPollScheduler` at module init
 * so the scheduler can dispatch polls for Kafka-backed polling triggers.
 *
 * Key format: `kafka.kafka-consume` — matches the `vendor.componentName`
 * convention enforced by `TriggerPollScheduler.executePoll`.
 */
@Injectable()
export class KafkaPollProvider implements OnModuleInit {
  constructor(private readonly scheduler: TriggerPollScheduler) {}

  onModuleInit(): void {
    this.scheduler.registerPollFunction('kafka', 'kafka-consume', kafkaPollFunction);
  }
}
