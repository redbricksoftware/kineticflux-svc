import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { FlowRun, PermissionENUM } from '@integrationbuilder/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { ListRunsQueryDTO } from '../dto/listRuns.dto';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto';
import { RunsQueryService } from '../services/runsQuery.service';
import { RunsRerunService } from '../services/runsRerun.service';

@ApiTags('runs')
@Controller('organizations/:orgId/runs')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RunsController {
  constructor(
    private readonly rerun: RunsRerunService,
    private readonly query: RunsQueryService,
  ) {}

  @Post(':flowRunId/rerun')
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  async rerunRun(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Body() body: RerunRunRequestDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<{ flowRunId: string }> {
    const run = await this.rerun.rerun(orgId, flowRunId, body, user?.sub);
    return { flowRunId: run.flowRunId };
  }

  @Get(':flowRunId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  get(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
  ): Promise<FlowRun> {
    return this.query.get(orgId, flowRunId);
  }

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  list(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() q: ListRunsQueryDTO,
  ): Promise<FlowRun[]> {
    return this.query.list(orgId, q);
  }
}
