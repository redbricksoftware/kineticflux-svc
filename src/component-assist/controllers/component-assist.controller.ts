import { Body, Controller, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { IsString, IsUUID } from 'class-validator';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { ComponentAssistService } from '../services/component-assist.service';
import { createSseSink } from '../../assist/services/assist-stream.service';

class StreamComponentAssistDTO {
  @IsUUID()
  vertexId!: string;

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
@Controller('organizations/:orgId/flows/:flowId/component-assist')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentAssistController {
  constructor(private readonly svc: ComponentAssistService) {}

  @Post('stream')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary:
      'Ephemeral per-vertex proposal stream. No persistence. Emits one tool-call/tool-result/done per turn.',
  })
  async stream(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: StreamComponentAssistDTO,
    @Req() _req: Request,
    @Res() res: Response,
  ): Promise<void> {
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
