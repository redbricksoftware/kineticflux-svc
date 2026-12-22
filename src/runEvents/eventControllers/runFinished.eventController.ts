import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { RunEvent, TerminalStatusString } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import type { RunEndedEventPayload } from '../../runs/runTerminalEvent.js';
import { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_STREAM_MAXLEN } from '../runEvents.constants.js';
import { PUBLISH_REDIS_CLIENT } from '../services/streamToPubSubBridge.service.js';

type RunEnded = Pick<RunEndedEventPayload, 'flowRunId' | 'runFinishedSent'>;

/**
 * Puts `run-finished` on the event stream for a run that no worker finished: its
 * worker was lost, it was cancelled while it waited, or an on-prem agent ran it.
 * Without the event a live view keeps waiting although the run is over.
 *
 * Over the client that only publishes: the one that reads the stream blocks for up
 * to 30 seconds at a time.
 */
@Injectable()
export class RunFinishedEventController {
  private readonly log = new Logger(RunFinishedEventController.name);

  constructor(@Inject(PUBLISH_REDIS_CLIENT) private readonly redis: Redis) {}

  @OnEvent('run.completed')
  onCompleted(payload: RunEnded): void {
    this.send(payload, 'SUCCEEDED');
  }

  @OnEvent('run.failed')
  onFailed(payload: RunEnded): void {
    this.send(payload, 'FAILED');
  }

  @OnEvent('run.timed_out')
  onTimedOut(payload: RunEnded): void {
    this.send(payload, 'TIMED_OUT');
  }

  @OnEvent('run.cancelled')
  onCancelled(payload: RunEnded): void {
    this.send(payload, 'CANCELLED');
  }

  /** Not awaited by anybody: a live view that misses this ends at its idle timeout. */
  private send(payload: RunEnded | undefined, status: TerminalStatusString): void {
    if (!payload?.flowRunId || payload.runFinishedSent) return;
    const event = { type: 'run-finished', category: 'terminal', runId: payload.flowRunId, ts: new Date().toISOString(), status } as RunEvent;
    this.redis.xadd(RUN_EVENTS_STREAM_KEY, 'MAXLEN', '~', String(RUN_EVENTS_STREAM_MAXLEN), '*', 'event', JSON.stringify(event)).catch((err: unknown) => {
      this.log.warn(`run-finished of run ${payload.flowRunId} could not be sent: ${(err as Error).message}`);
    });
  }
}
