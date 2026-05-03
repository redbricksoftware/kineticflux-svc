import {
  BadRequestException,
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

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async create(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Body() body: CreateFlowDTO,
    @CurrentUser() user: RequestUser,
  ) {
    if (body.organizationId && body.organizationId !== organizationId) {
      throw new BadRequestException(
        'body.organizationId must match path :orgId',
      );
    }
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
}
