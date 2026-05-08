import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { FlowRun, PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { ListRunsQueryDTO } from '../dto/listRuns.dto';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto';
import { RunsCancelService } from '../services/runsCancel.service';
import { RunsQueryService } from '../services/runsQuery.service';
import { RunsRerunService } from '../services/runsRerun.service';
import { RunStatusENUM } from '@kineticflux/shared-dto';

@ApiTags('runs')
@Controller('organizations/:orgId/runs')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RunsController {
  constructor(
    private readonly rerun: RunsRerunService,
    private readonly cancel: RunsCancelService,
    private readonly query: RunsQueryService,
  ) {}

  @Post(':flowRunId/rerun')
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  async rerunRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: RerunRunRequestDTO, @CurrentUser() user: RequestUser): Promise<{ flowRunId: string }> {
    const run = await this.rerun.rerun(orgId, flowRunId, body, user?.sub);
    return { flowRunId: run.flowRunId };
  }

  @Post(':flowRunId/cancel')
  @HttpCode(202)
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  cancelRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<{ flowRunId: string; status: RunStatusENUM }> {
    return this.cancel.cancel(orgId, flowRunId);
  }

  @Get(':flowRunId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  get(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<FlowRun> {
    return this.query.get(orgId, flowRunId);
  }

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  list(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: ListRunsQueryDTO): Promise<FlowRun[]> {
    return this.query.list(orgId, q);
  }
}
