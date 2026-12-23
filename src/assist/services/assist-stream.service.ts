import { Injectable, Logger } from '@nestjs/common';
import { AssistStreamEvent, AssistToolNameENUM, AssistFormDescriptor, AssistFormSubmissionValues, FlowGraph } from '@kineticflux/shared-dto';
import type { AssistConfirmationSubmission } from '@kineticflux/shared-dto';
import { posIntEnv } from '../../shared/config/posIntEnv.js';

export interface SseSink {
  emit: (event: AssistStreamEvent) => void;
  close: () => void;
  /** The stored answer that this stream fills. An error that ends the turn belongs to it. */
  answerId?: string;
}

/**
 * Idle gap after which the sink writes a keep-alive comment frame.
 *
 * An Assist turn is legitimately quiet for long stretches — a tool call can run
 * for minutes with nothing to stream — and any intermediary on the path (ALB,
 * nginx, a corporate proxy) will cut a connection that has sent no bytes inside
 * its idle window. Those windows are commonly 60s, so 25s leaves room for one
 * lost beat before anything decides the stream is dead.
 */
export const SSE_HEARTBEAT_MS = posIntEnv(process.env.ASSIST_SSE_HEARTBEAT_MS, 25_000, 1_000);

@Injectable()
export class AssistStreamService {
  emitTextDelta(sink: SseSink, messageId: string, delta: string): void {
    sink.emit({ type: 'text-delta', messageId, delta });
  }

  emitToolCall(sink: SseSink, messageId: string, callId: string, toolName: AssistToolNameENUM, args: unknown): void {
    sink.emit({ type: 'tool-call', messageId, callId, toolName, args });
  }

  emitToolResult(sink: SseSink, messageId: string, callId: string, result: unknown, isError = false): void {
    sink.emit({ type: 'tool-result', messageId, callId, result, isError });
  }

  emitFlowSnapshot(sink: SseSink, messageId: string, graph: FlowGraph): void {
    sink.emit({ type: 'flow-snapshot', messageId, graph });
  }

  emitFormPrompt(sink: SseSink, messageId: string, callId: string, form: AssistFormDescriptor): void {
    sink.emit({ type: 'form-prompt', messageId, callId, form });
  }

  emitFormSubmission(sink: SseSink, messageId: string, callId: string, values: AssistFormSubmissionValues | AssistConfirmationSubmission): void {
    // Caller MUST have already redacted secrets to { variableName }. A
    // confirmation resume passes the { __confirmation, confirmed } object here.
    sink.emit({ type: 'form-submission', messageId, callId, values });
  }

  emitConfirmationRequired(sink: SseSink, messageId: string, callId: string, toolName: string, summary: { title: string; detail: string }): void {
    sink.emit({ type: 'confirmation-required', messageId, callId, toolName, summary });
  }

  emitUsage(sink: SseSink, messageId: string, inputTokens: number, outputTokens: number, cacheCreationTokens: number, cacheReadTokens: number, costUsd: string, modelId: string): void {
    sink.emit({ type: 'usage', messageId, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, costUsd, modelId });
  }

  emitError(sink: SseSink, messageId: string, code: string, message: string): void {
    sink.emit({ type: 'error', messageId, code, message });
  }

  emitWarning(sink: SseSink, messageId: string, code: string, message: string): void {
    sink.emit({ type: 'warning', messageId, code, message });
  }

  emitDone(sink: SseSink, messageId: string): void {
    sink.emit({ type: 'done', messageId });
    sink.close();
  }
}

/**
 * Build a real SseSink wrapping a NestJS Response. Controllers call this and
 * pass the sink to AssistService.sendUserMessage.
 *
 * The sink tracks a closed flag so that once close() is called (either by the
 * controller's response 'close' listener or by the normal dispatch-loop teardown),
 * any subsequent emit() calls become no-ops. This prevents
 * Cannot write after end rejections when the client disconnects mid-stream.
 *
 * KEEP-ALIVE: an idle stream gets a `: ping` comment frame every
 * {@link SSE_HEARTBEAT_MS}. A comment is the right shape — `EventSource` drops
 * it before dispatch, so it reaches no handler and can never be mistaken for an
 * event; its only job is putting bytes on the wire so an intermediary's idle
 * timer stays reset. The timer is re-armed after every real emit, so a busy
 * stream never pays for a beat it doesn't need.
 */
export function createSseSink(res: { write: (s: string) => void; end: () => void }): SseSink {
  const logger = new Logger('AssistSseSink');
  let closed = false;
  let beat: ReturnType<typeof setTimeout> | undefined;

  const disarm = (): void => {
    if (beat !== undefined) {
      clearTimeout(beat);
      beat = undefined;
    }
  };

  const arm = (): void => {
    if (closed) return;
    beat = setTimeout(() => {
      if (closed) return;
      // A throw inside a timer callback has no caller to catch it: it would reach
      // process-guards' uncaughtException handler and take the pod down. A dead
      // socket is exactly when this write fails, so it is caught and the sink is
      // marked closed rather than retried.
      try {
        res.write(': ping\n\n');
      } catch (err) {
        closed = true;
        logger.debug(`SSE heartbeat write failed — treating stream as closed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      arm();
    }, SSE_HEARTBEAT_MS);
    // Never hold the process open for a keep-alive.
    beat.unref();
  };

  arm();

  return {
    emit(event: AssistStreamEvent): void {
      if (closed) return;
      disarm();
      res.write(`event: ${event.type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      arm();
    },
    close(): void {
      if (closed) return;
      closed = true;
      disarm();
      res.end();
    },
  };
}
