import { Controller, Get, Headers, Logger, Param, ParseUUIDPipe, Res, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { GlobalExceptionFilter } from '../../exception.filter.js';
import { RunEventsService } from '../services/runEvents.service.js';

@ApiTags('Runs')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Run not in this organization or caller lacks FLOW_READ.' })
@UseFilters(GlobalExceptionFilter)
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/runs/:flowRunId')
export class RunEventsController {
  private readonly logger = new Logger(RunEventsController.name);

  constructor(private readonly svc: RunEventsService) {}

  @ApiOperation({
    summary: 'Stream run events as Server-Sent Events',
    description: [
      'Opens an EventSource-compatible SSE stream of `RunEvent` items for the given run.',
      'Each event is a single `data: <json>` line where the JSON object is one of the `RunEvent` discriminants (run-started, vertex-started, vertex-retrying, vertex-built, vertex-failed, vertex-failed-handled, vertex-cancelled, vertex-skipped, run-finished).',
      'Honors the `Last-Event-ID` request header for resume; the server replays missed events from the per-run buffer.',
      'Connection is kept alive with periodic comment heartbeats. Requires FLOW_READ.',
    ].join(' '),
  })
  @ApiProduces('text/event-stream')
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id to stream events for' })
  @ApiOkResponse({ description: 'SSE stream of `RunEvent` items.' })
  @ApiNotFoundResponse({ description: 'Run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Get('events')
  async stream(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Headers('last-event-id') lastEventId: string | undefined, @Res() res: Response, @CurrentUser() user: RequestUser): Promise<void> {
    if (process.env.SSE_GATEWAY_DEPLOYED === 'true') {
      this.logger.warn(`Direct SSE hit on svc for run ${flowRunId} — should route to sse-gateway`);
    }
    await this.svc.assertOwnership(orgId, flowRunId);
    // SSE headers and per-org cap check are handled inside pipeStream so the
    // 429 cap-rejection can return JSON (not a partially-flushed event stream).
    await this.svc.pipeStream(orgId, flowRunId, lastEventId, res, user.sub);
  }
}
