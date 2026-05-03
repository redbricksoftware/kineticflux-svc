import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { FlowService } from '../services/flow.service';

@ApiTags('Flows')
@Controller('organizations/:organizationId/flows')
export class FlowController {
  constructor(private readonly flowService: FlowService) {}

  @Get(':flowId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getOne(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
  ) {
    return this.flowService.findOne(organizationId, flowId);
  }
}
