import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { RunTerminalEventPayload } from '@kineticflux/shared-dto';
import { WebhookOutboundDispatcherService } from '../services/webhookOutboundDispatcher.service.js';

/**
 * Subscribes to all terminal-status run events and delegates to the outbound
 * webhook dispatcher. If the flow has no webhookUrl configured, the dispatcher
 * short-circuits immediately.
 */
@Injectable()
export class RunTerminalWebhookEventController {
  private readonly log = new Logger(RunTerminalWebhookEventController.name);

  constructor(private readonly dispatcher: WebhookOutboundDispatcherService) {}

  @OnEvent('run.completed')
  async onRunCompleted(payload: RunTerminalEventPayload): Promise<void> {
    await this.dispatch('run.completed', payload);
  }

  @OnEvent('run.failed')
  async onRunFailed(payload: RunTerminalEventPayload): Promise<void> {
    await this.dispatch('run.failed', payload);
  }

  @OnEvent('run.timed_out')
  async onRunTimedOut(payload: RunTerminalEventPayload): Promise<void> {
    await this.dispatch('run.timed_out', payload);
  }

  @OnEvent('run.cancelled')
  async onRunCancelled(payload: RunTerminalEventPayload): Promise<void> {
    await this.dispatch('run.cancelled', payload);
  }

  private async dispatch(eventName: string, payload: RunTerminalEventPayload): Promise<void> {
    if (!payload?.organizationId || !payload?.flowId || !payload?.flowRunId) {
      this.log.warn(`${eventName} payload missing required fields; skipping webhook dispatch`);
      return;
    }
    await this.dispatcher.dispatchIfConfigured(eventName, payload);
  }
}
