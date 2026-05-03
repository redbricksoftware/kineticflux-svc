import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PermissionENUM, UpdateFlowDTO } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { FlowService } from '../services/flow.service';

@ApiTags('Flows')
@Controller('organizations/:orgId/flows')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowController {
  constructor(private readonly flowService: FlowService) {}

  @Get(':flowId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getOne(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
  ) {
    return this.flowService.findOne(organizationId, flowId);
  }

  @Patch(':flowId')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async patch(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: UpdateFlowDTO,
  ) {
    return this.flowService.update(organizationId, flowId, body);
  }
}
