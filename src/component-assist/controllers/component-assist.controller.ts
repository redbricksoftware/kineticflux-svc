import { Body, Controller, Param, ParseUUIDPipe, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiProperty, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { ComponentAssistService } from '../services/component-assist.service.js';
import { createSseSink } from '../../assist/services/assist-stream.service.js';

// 20 streaming calls per minute per IP. Each call hits the Anthropic API — an
// uncapped endpoint is a direct path to platform API-key exhaustion. Sec H1.
const COMPONENT_ASSIST_STREAM_THROTTLE = { default: { ttl: 60_000, limit: 20 } } as const;

export class StreamComponentAssistDTO {
  @ApiProperty({
    description: 'In-flow vertex id whose component config the assist turn will propose to update.',
    example: 'node-slack-1',
    type: String,
    format: 'uuid',
  })
  @IsUUID()
  vertexId!: string;

  @ApiProperty({
    description: 'Free-form user prompt that drives the LLM turn.',
    example: 'Set the channel to #engineering and message to the failure summary.',
    type: String,
    maxLength: 4000,
  })
  @IsString()
  @MaxLength(4000)
  userPrompt!: string;

  @ApiProperty({
    description: 'The settings of the vertex as the canvas has them, saved or not: input name -> value. Without it the stored ones are used. Secrets in it are hidden before the model reads it.',
    example: { url: 'https://api.example.com/orders' },
    type: Object,
    required: false,
  })
  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;
}

/**
 * Per-vertex Assist surface. Drives one ephemeral LLM turn that yields a
 * `propose_config_update` tool call (or an `error` after a validation retry).
 *
 * Persists nothing — the popover is single-instance and disposable. The
 * separate flow-level Assist surface owns durable conversation history.
 */
@ApiTags('Component Assist')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@Controller('organizations/:orgId/flows/:flowId/component-assist')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentAssistController {
  constructor(private readonly svc: ComponentAssistService) {}

  @Post('stream')
  @Throttle(COMPONENT_ASSIST_STREAM_THROTTLE)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Ephemeral per-vertex proposal stream',
    description: [
      'Drives one ephemeral LLM turn for the given vertex. Persists nothing — the popover is single-instance and disposable.',
      '',
      'Response is `text/event-stream`. Each SSE event has shape `event: <type>\\ndata: <json>` and terminates with a `done` event. Event `type` values include `tool-call`, `tool-result`, `error`, and `done`.',
      '',
      'Errors that fire before the LLM emits anything (cross-org access, missing vertex, `assistEnabled === false`) bubble as standard HTTP responses (e.g. 404). Mid-stream failures emit a final `error` event then close the stream.',
      '',
      'Requires FLOW_EDIT on the org.',
    ].join('\n'),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Owning flow id.' })
  @ApiBody({ type: StreamComponentAssistDTO })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({ description: 'SSE stream of `tool-call` / `tool-result` / `error` / `done` events.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Flow / vertex not found in this org, or `assistEnabled === false` on the target component.' })
  async stream(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: StreamComponentAssistDTO, @Res() res: Response): Promise<void> {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Intentionally NOT calling res.flushHeaders() — headers stay buffered
    // until the first emit. That way NotFoundException (cross-org, missing
    // vertex, assistEnabled=false) bubbles to Nest's exception filter as a
    // proper HTTP 404 instead of a 200/201 SSE response with an error event.
    // The client went away before the turn began.
    if (res.destroyed) return;
    const sink = createSseSink(res);
    // Stream lifecycle (W15): abort the Anthropic stream when the SSE client
    // disconnects. The service wraps sink.close with an AbortController; calling
    // sink.close() here triggers the abort. Without this, the service's abort
    // wiring is dead — the AbortController is never fired on client disconnect.
    // On the response: the request emits its 'close' as soon as its body is read.
    res.on('close', () => sink.close());
    try {
      await this.svc.stream$(orgId, flowId, body.vertexId, body.userPrompt, sink, body.settings);
    } catch (e) {
      if (res.destroyed) return; // the client is gone, and its leaving is what broke the stream
      if (!res.headersSent) {
        // Service threw before emitting anything — let Nest map the exception
        // to its proper status code (NotFoundException → 404, etc).
        throw e;
      }
      // Mid-stream failure (rare — most validation errors are caught inside
      // the loop and emitted as 'error' events). Emit a generic SSE error so
      // the client gets a terminal signal.
      // messageId is '' here per the AssistStreamEvent convention documented in
      // shared-dto/src/assist/assist-stream-event.dto.ts: catch-all errors that
      // fire before any assistant message is allocated use an empty string.
      sink.emit({
        type: 'error',
        messageId: '',
        code: 'stream_error',
        message: (e as Error).message,
      });
      sink.close();
    }
  }
}
