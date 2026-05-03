import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CreateFlowDTO,
  PermissionENUM,
  UpdateFlowDTO,
} from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import {
  CurrentUser,
  type RequestUser,
} from '../../auth/decorators/user.decorator';
import { FlowService } from '../services/flow.service';

@ApiTags('Flows')
@Controller('organizations/:orgId/flows')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowController {
  constructor(private readonly flowService: FlowService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string) {
    return this.flowService.listForOrg(organizationId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async create(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Body() body: CreateFlowDTO,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.create(organizationId, body, user.sub);
  }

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

  @Post(':flowId/disable')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async disable(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.disable(organizationId, flowId, user.sub);
  }

  @Post(':flowId/enable')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async enable(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.enable(organizationId, flowId, user.sub);
  }
}
