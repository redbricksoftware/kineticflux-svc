import { Injectable } from '@nestjs/common';
import { AssistStreamEvent, AssistToolNameENUM, AssistFormDescriptor, AssistFormSubmissionValues, FlowGraph } from '@kineticflux/shared-dto';
import type { AssistConfirmationSubmission } from '@kineticflux/shared-dto';

export interface SseSink {
  emit: (event: AssistStreamEvent) => void;
  close: () => void;
}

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
 * controller's req 'close' listener or by the normal dispatch-loop teardown),
 * any subsequent emit() calls become no-ops. This prevents
 * Cannot write after end rejections when the client disconnects mid-stream.
 */
export function createSseSink(res: { write: (s: string) => void; end: () => void }): SseSink {
  let closed = false;
  return {
    emit(event: AssistStreamEvent): void {
      if (closed) return;
      res.write(`event: ${event.type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    close(): void {
      if (closed) return;
      closed = true;
      res.end();
    },
  };
}
