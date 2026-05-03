import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseFilters,
  UseGuards,
  Version,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { GlobalExceptionFilter } from '../../exception.filter';
import { RunEventsService } from '../services/runEvents.service';

@ApiTags('Runs')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseFilters(GlobalExceptionFilter)
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/runs/:flowRunId')
export class RunEventsController {
  constructor(private readonly svc: RunEventsService) {}

  @ApiOperation({ summary: 'Stream run events as SSE for a given run' })
  @ApiResponse({ status: 200, description: 'SSE event stream.' })
  @ApiResponse({ status: 403, description: 'Forbidden — run not in org or no FLOW_READ.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Version('1')
  @Get('events')
  async stream(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    await this.svc.assertOwnership(orgId, flowRunId);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    await this.svc.pipeStream(flowRunId, lastEventId, res);
  }

  @ApiOperation({ summary: 'Cancel an in-flight run' })
  @ApiResponse({ status: 202, description: 'Cancel request accepted.' })
  @ApiResponse({ status: 403, description: 'Forbidden — run not in org or no FLOW_EXECUTE.' })
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  @Version('1')
  @HttpCode(202)
  @Post('cancel')
  async cancel(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
  ): Promise<void> {
    await this.svc.assertOwnership(orgId, flowRunId);
    await this.svc.publishCancel(flowRunId);
  }
}
