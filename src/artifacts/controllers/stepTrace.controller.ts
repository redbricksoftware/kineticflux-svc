import { Controller, Get, Param, ParseUUIDPipe, Res, UseGuards } from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { StepTraceService } from '../services/stepTrace.service.js';

@ApiTags('artifacts')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/runs/:flowRunId/step-trace')
export class StepTraceController {
  constructor(private readonly traces: StepTraceService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'The step trace of a finished run, one JSON object per line',
    description:
      'Streamed. Credentials in it are hidden, as in the live view of the run, and a line that cannot be shown is replaced by one with an `error` block. A connection that breaks off means that the trace is not complete: also when it is taken too slowly (less than 64 KB/s after the first 30 s), or when the same person opens the trace of the same run again. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiProduces('application/x-ndjson')
  @ApiOkResponse({ description: 'The lines of the trace.', schema: { type: 'string' } })
  @ApiNotFoundResponse({ description: 'The run has no trace in this organization, or it has expired.' })
  @ApiTooManyRequestsResponse({ description: 'The organization reads too many traces at once (STEP_TRACE_BUSY). Retry after `Retry-After` seconds.' })
  @ApiServiceUnavailableResponse({ description: 'The server sends too many traces at once (STEP_TRACE_BUSY). Retry after `Retry-After` seconds.' })
  @ApiBadGatewayResponse({ description: 'The store did not answer. Retry.' })
  async read(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @CurrentUser() user: RequestUser, @Res() res: Response): Promise<void> {
    const left = new AbortController();
    res.once('close', () => left.abort());
    if (res.destroyed) return;
    // Without a length: the credentials in the lines are taken out while they are sent.
    await this.traces.send(orgId, flowRunId, user.sub, left.signal, () => {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res;
    });
  }
}
