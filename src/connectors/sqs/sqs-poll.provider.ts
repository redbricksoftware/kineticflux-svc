import { Injectable, OnModuleInit } from '@nestjs/common';
import { sqsPollFunction } from '@kineticflux/runner/dist/connectors/sqs/index.js';
import { TriggerPollScheduler } from '../../triggers/services/triggerPollScheduler.service.js';

/**
 * Registers the SQS poll function with `TriggerPollScheduler` at module init
 * so the scheduler can dispatch polls for SQS-backed polling triggers.
 *
 * Key format: `sqs.sqs-receive-messages` — matches the `vendor.componentName`
 * convention enforced by `TriggerPollScheduler.executePoll`.
 */
@Injectable()
export class SqsPollProvider implements OnModuleInit {
  constructor(private readonly scheduler: TriggerPollScheduler) {}

  onModuleInit(): void {
    this.scheduler.registerPollFunction('sqs', 'sqs-receive-messages', sqsPollFunction);
  }
}
