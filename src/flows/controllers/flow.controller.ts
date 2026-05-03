import { Body, Controller, Get, Param, ParseUUIDPipe, Patch } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PermissionENUM, UpdateFlowDTO } from '@integrationbuilder/shared-dto';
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

  @Patch(':flowId')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async patch(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: UpdateFlowDTO,
  ) {
    return this.flowService.update(organizationId, flowId, body);
  }
}
