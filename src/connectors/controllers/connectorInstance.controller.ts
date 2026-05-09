import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CreateConnectorInstanceDTO, PermissionENUM, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { ConnectorInstanceService } from '../services/connectorInstance.service';

@ApiTags('Connectors — Instances')
@Controller('organizations/:orgId/connectors')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ConnectorInstanceController {
  constructor(private readonly instanceService: ConnectorInstanceService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string) {
    return this.instanceService.listForOrg(organizationId);
  }

  @Get(':id')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async findOne(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('id', ParseUUIDPipe) connectorInstanceId: string,
  ) {
    return this.instanceService.findById(organizationId, connectorInstanceId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  async create(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Body() body: CreateConnectorInstanceDTO,
    @CurrentUser() user: RequestUser,
  ) {
    return this.instanceService.create(organizationId, body, user.sub);
  }

  @Patch(':id')
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  async update(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('id', ParseUUIDPipe) connectorInstanceId: string,
    @Body() body: UpdateConnectorInstanceDTO,
    @CurrentUser() user: RequestUser,
  ) {
    return this.instanceService.update(organizationId, connectorInstanceId, body, user.sub);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  async delete(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('id', ParseUUIDPipe) connectorInstanceId: string,
    @CurrentUser() user: RequestUser,
  ) {
    await this.instanceService.delete(organizationId, connectorInstanceId, user.sub);
  }
}
