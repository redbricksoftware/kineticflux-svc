import { Injectable } from '@nestjs/common';
import {
  AssistStreamEvent,
  AssistToolNameENUM,
  AssistFormDescriptor,
  AssistFormSubmissionValues,
} from '@kineticflux/shared-dto';

export interface SseSink {
  emit(event: AssistStreamEvent): void;
  close(): void;
}

@Injectable()
export class AssistStreamService {
  emitTextDelta(sink: SseSink, messageId: string, delta: string): void {
    sink.emit({ type: 'text-delta', messageId, delta });
  }

  emitToolCall(
    sink: SseSink,
    messageId: string,
    callId: string,
    toolName: AssistToolNameENUM,
    args: unknown,
  ): void {
    sink.emit({ type: 'tool-call', messageId, callId, toolName, args });
  }

  emitToolResult(sink: SseSink, messageId: string, callId: string, result: unknown): void {
    sink.emit({ type: 'tool-result', messageId, callId, result });
  }

  emitFormPrompt(
    sink: SseSink,
    messageId: string,
    callId: string,
    form: AssistFormDescriptor,
  ): void {
    sink.emit({ type: 'form-prompt', messageId, callId, form });
  }

  emitFormSubmission(
    sink: SseSink,
    messageId: string,
    callId: string,
    values: AssistFormSubmissionValues,
  ): void {
    // Caller MUST have already redacted secrets to { variableName }
    sink.emit({ type: 'form-submission', messageId, callId, values });
  }

  emitUsage(
    sink: SseSink,
    messageId: string,
    inputTokens: number,
    outputTokens: number,
    costUsd: string,
    modelId: string,
  ): void {
    sink.emit({ type: 'usage', messageId, inputTokens, outputTokens, costUsd, modelId });
  }

  emitError(sink: SseSink, messageId: string, code: string, message: string): void {
    sink.emit({ type: 'error', messageId, code, message });
  }

  emitDone(sink: SseSink, messageId: string): void {
    sink.emit({ type: 'done', messageId });
    sink.close();
  }
}

/**
 * Build a real SseSink wrapping a NestJS Response. Controllers call this and
 * pass the sink to AssistService.sendUserMessage.
 */
export function createSseSink(res: { write: (s: string) => void; end: () => void }): SseSink {
  return {
    emit(event: AssistStreamEvent): void {
      res.write(`event: ${event.type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    close(): void {
      res.end();
    },
  };
}
