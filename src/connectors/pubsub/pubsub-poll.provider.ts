import { Injectable, OnModuleInit } from '@nestjs/common';
import { pubsubPollFunction } from '@kineticflux/runner/dist/connectors/pubsub/index.js';
import { TriggerPollScheduler } from '../../triggers/services/triggerPollScheduler.service.js';

/**
 * Registers the Pub/Sub poll function with `TriggerPollScheduler` at module init
 * so the scheduler can dispatch polls for Pub/Sub-backed polling triggers.
 *
 * Key format: `pubsub.pubsub-pull` — matches the `vendor.componentName`
 * convention enforced by `TriggerPollScheduler.executePoll`.
 */
@Injectable()
export class PubSubPollProvider implements OnModuleInit {
  constructor(private readonly scheduler: TriggerPollScheduler) {}

  onModuleInit(): void {
    this.scheduler.registerPollFunction('pubsub', 'pubsub-pull', pubsubPollFunction);
  }
}
