import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse, ApiBody } from '@nestjs/swagger';
import { AssistUserConfigViewDTO, PermissionENUM, UpdateAssistUserConfigDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AssistAvailabilityViewDTO } from '../dto/assist-availability.dto.js';
import { AssistModelRegistryEntryDTO } from '../dto/assist-model-registry-entry.dto.js';
import { AssistModelRegistryService, type AssistModelEntry } from '../services/assist-model-registry.service.js';
import { AssistUserConfigService } from '../services/assist-user-config.service.js';

@ApiTags('Assist Config — User')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks FLOW_EDIT (for the availability: FLOW_READ) in this org.' })
@Controller('organizations/:orgId/assist-config/me')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistUserConfigController {
  constructor(
    private readonly svc: AssistUserConfigService,
    private readonly models: AssistModelRegistryService,
  ) {}

  @ApiOperation({
    summary: 'List the Assist models available for a personal key.',
    description: 'Same catalog as the org and platform endpoints, readable by any member who can save a personal Assist config.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [AssistModelRegistryEntryDTO] })
  @Get('models')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  listModels(): AssistModelEntry[] {
    return this.models.list();
  }

  @ApiOperation({
    summary: 'Whether Assist can be used here.',
    description: 'Tells every member whether Assist is available to him and why not. It names no provider, model or key; the org config itself stays with those who may configure it.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: AssistAvailabilityViewDTO })
  @Get('availability')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async availability(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser): Promise<AssistAvailabilityViewDTO> {
    return this.svc.getAvailability(orgId, user.sub);
  }

  @ApiOperation({
    summary: 'Get my personal Assist config.',
    description: "Returns the caller's own per-user Assist config view (provider, modelId, hasApiKey, baseUrl, updatedAt). The API key is NEVER echoed. Self-scoped: the user id is taken from the access token, never from a parameter.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: AssistUserConfigViewDTO })
  @Get()
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async getMine(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser): Promise<AssistUserConfigViewDTO> {
    return this.svc.getMyConfigView(orgId, user.sub);
  }

  @ApiOperation({
    summary: 'Create/update my personal Assist config (BYO-key).',
    description: "Sets the caller's personal provider/model/key/baseUrl. Send apiKey only when setting/rotating. Self-scoped by access-token user id.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiBody({ type: UpdateAssistUserConfigDTO })
  @ApiOkResponse({ type: AssistUserConfigViewDTO })
  @Patch()
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async patchMine(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body: UpdateAssistUserConfigDTO): Promise<AssistUserConfigViewDTO> {
    return this.svc.upsertMyConfig(orgId, user.sub, body);
  }

  @ApiOperation({
    summary: 'Remove my personal Assist config.',
    description: "Deletes the caller's personal Assist config and best-effort revokes the stored key. Self-scoped by access-token user id.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiNoContentResponse()
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async deleteMine(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.svc.deleteMyConfig(orgId, user.sub);
  }
}
