import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AssistOrgConfigViewDTO, PermissionENUM, UpdateAssistOrgConfigDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { AssistConfigService } from '../services/assist-config.service';

@ApiTags('Assist Config — Org')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@ApiResponse({ status: 403, description: 'Forbidden.' })
@Controller('organizations/:orgId/assist-config')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistOrgConfigController {
  constructor(private readonly svc: AssistConfigService) {}

  @ApiOperation({ summary: 'Get org-level Assist configuration (redacted — never echoes the API key)' })
  @ApiResponse({ status: 200, description: 'Org config view.' })
  @Get()
  @RequirePermissions(PermissionENUM.ASSIST_ORG_CONFIGURE)
  async get(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<AssistOrgConfigViewDTO> {
    return this.svc.getOrgConfigView(orgId);
  }

  @ApiOperation({ summary: 'Update org-level Assist configuration (mode, provider, modelId, API key rotation)' })
  @ApiResponse({ status: 200, description: 'Updated org config view.' })
  @Patch()
  @RequirePermissions(PermissionENUM.ASSIST_ORG_CONFIGURE)
  async patch(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @CurrentUser() user: RequestUser,
    @Body() body: UpdateAssistOrgConfigDTO,
  ): Promise<AssistOrgConfigViewDTO> {
    // Flatten the actor's effective permissions for THIS org. Include both
    // platform-level (organizationId === null) and entries matching this orgId.
    // The service uses these for validateModeTransition's PLATFORM_ADMIN escape
    // hatch (upward transitions) and for the ASSIST_ORG_CONFIGURE base perm.
    const actorPerms = (user.userPermissions ?? [])
      .filter((e) => e.organizationId === null || e.organizationId === orgId)
      .flatMap((e) => e.permissions);
    await this.svc.updateOrgConfig(orgId, user.sub, actorPerms, body);
    return this.svc.getOrgConfigView(orgId);
  }

  @ApiOperation({ summary: 'List models available from a local Ollama instance (org-scoped)' })
  @ApiResponse({ status: 200, description: 'Model names from Ollama /api/tags.' })
  @Get('ollama-models')
  @RequirePermissions(PermissionENUM.ASSIST_ORG_CONFIGURE)
  async listOllamaModels(@Query('baseUrl') baseUrl = 'http://localhost:11434'): Promise<{ models: string[] }> {
    return this.svc.listOllamaModels(baseUrl);
  }
}
