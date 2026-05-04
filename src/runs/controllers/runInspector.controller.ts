import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RunErrorDTO } from '../dto/runError.dto';
import { RunVertexOutputDTO } from '../dto/runVertexOutput.dto';
import { RunInspectorService } from '../services/runInspector.service';

@ApiTags('runs')
@Controller('organizations/:orgId/runs/:flowRunId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RunInspectorController {
  constructor(private readonly inspector: RunInspectorService) {}

  @Get('vertices/:vertexId/output')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  getVertexOutput(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Param('vertexId') vertexId: string,
  ): Promise<RunVertexOutputDTO> {
    return this.inspector.getVertexOutput(orgId, flowRunId, vertexId);
  }

  @Get('error')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  getError(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
  ): Promise<RunErrorDTO> {
    return this.inspector.getError(orgId, flowRunId);
  }
}
