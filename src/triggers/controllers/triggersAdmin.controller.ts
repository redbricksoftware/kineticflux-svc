import {
  Body,
  Controller,
  Delete,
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
  CreateTriggerDTO,
  PermissionENUM,
  Trigger,
  TriggerWithSecretDTO,
  UpdateTriggerDTO,
} from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { TriggerCrudService } from '../services/triggerCrud.service';

/**
 * Authenticated admin endpoints for managing Trigger rows. Org-scoped.
 *
 * The webhook-ingress endpoint (`POST /webhooks/:flowId/:triggerId`) lives
 * on a SEPARATE controller (WebhooksController) because it must remain
 * unauthenticated at the framework layer.
 */
@ApiTags('Triggers')
@Controller('organizations/:orgId/flows/:flowId/triggers')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TriggersAdminController {
  constructor(private readonly crud: TriggerCrudService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async create(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: CreateTriggerDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<TriggerWithSecretDTO> {
    return this.crud.create(organizationId, flowId, body, user.sub);
  }

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async list(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
  ): Promise<Trigger[]> {
    return this.crud.list(organizationId, flowId);
  }

  @Get(':triggerId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async findOne(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
  ): Promise<Trigger> {
    return this.crud.findOne(organizationId, flowId, triggerId);
  }

  @Patch(':triggerId')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async update(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
    @Body() body: UpdateTriggerDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<TriggerWithSecretDTO> {
    return this.crud.update(organizationId, flowId, triggerId, body, user.sub);
  }

  @Delete(':triggerId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async softDelete(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('triggerId', ParseUUIDPipe) triggerId: string,
  ): Promise<void> {
    return this.crud.softDelete(organizationId, flowId, triggerId);
  }
}
