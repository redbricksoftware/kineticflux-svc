import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AckAlertDTO, AlertRowDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { ListAlertsQueryDTO } from '../dto/listAlerts.dto';
import { AlertsAckService } from '../services/alertsAck.service';
import { AlertsQueryService } from '../services/alertsQuery.service';

@ApiTags('Alerts')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@Controller('organizations/:orgId/alerts')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AlertsController {
  constructor(
    private readonly query: AlertsQueryService,
    private readonly ack: AlertsAckService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List alerts for an organization',
    description: 'Returns alerts scoped to the org, filtered by severity/source/kind/since/until/ackOnly/resolved. Default window is the last hour. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ type: [AlertRowDTO], description: 'List of alerts matching the filters.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  list(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: ListAlertsQueryDTO): Promise<AlertRowDTO[]> {
    return this.query.list(orgId, q);
  }

  @Get(':alertId')
  @ApiOperation({
    summary: 'Get a single alert',
    description: 'Returns a single alert by id, scoped to the org. Cross-org returns 404 (never leaks existence). Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'alertId', type: String, format: 'uuid', description: 'Alert id' })
  @ApiOkResponse({ type: AlertRowDTO, description: 'The requested alert.' })
  @ApiNotFoundResponse({ description: 'Alert not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  get(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('alertId', ParseUUIDPipe) alertId: string): Promise<AlertRowDTO> {
    return this.query.get(orgId, alertId);
  }

  @Post(':alertId/ack')
  @ApiOperation({
    summary: 'Acknowledge an alert',
    description: 'Sets ackAt + ackBy on the alert. Idempotent — re-acking returns the existing row. Body is empty in v1 (reserved for forward compat). Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'alertId', type: String, format: 'uuid', description: 'Alert id' })
  @ApiOkResponse({ type: AlertRowDTO, description: 'The acknowledged alert.' })
  @ApiNotFoundResponse({ description: 'Alert not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  ackAlert(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('alertId', ParseUUIDPipe) alertId: string, @Body() _body: AckAlertDTO, @CurrentUser() user: RequestUser): Promise<AlertRowDTO> {
    return this.ack.ack(orgId, alertId, user.sub);
  }

  @Delete(':alertId')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Clear (hard-delete) an alert',
    description: 'Hard-deletes the alert row and emits alert.deleted. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'alertId', type: String, format: 'uuid', description: 'Alert id' })
  @ApiNoContentResponse({ description: 'Alert deleted.' })
  @ApiNotFoundResponse({ description: 'Alert not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async deleteAlert(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('alertId', ParseUUIDPipe) alertId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.ack.clear(orgId, alertId, user.sub);
  }
}
