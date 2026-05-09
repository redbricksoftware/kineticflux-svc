import { Body, Controller, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiProperty,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { IsString, IsUUID } from 'class-validator';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { ComponentAssistService } from '../services/component-assist.service';
import { createSseSink } from '../../assist/services/assist-stream.service';

class StreamComponentAssistDTO {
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
  })
  @IsString()
  userPrompt!: string;
}

/**
 * Per-vertex Assist surface. Drives one ephemeral LLM turn that yields a
 * `propose_config_update` tool call (or an `error` after a validation retry).
 *
 * Persists nothing — the popover is single-instance and disposable. The
 * separate flow-level Assist surface owns durable conversation history.
 */
@ApiTags('Component Assist')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@Controller('organizations/:orgId/flows/:flowId/component-assist')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentAssistController {
  constructor(private readonly svc: ComponentAssistService) {}

  @Post('stream')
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
  async stream(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: StreamComponentAssistDTO, @Req() _req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Intentionally NOT calling res.flushHeaders() — headers stay buffered
    // until the first emit. That way NotFoundException (cross-org, missing
    // vertex, assistEnabled=false) bubbles to Nest's exception filter as a
    // proper HTTP 404 instead of a 200/201 SSE response with an error event.
    const sink = createSseSink(res);
    try {
      await this.svc.stream$(orgId, flowId, body.vertexId, body.userPrompt, sink);
    } catch (e) {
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
