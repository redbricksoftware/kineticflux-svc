import { Body, Controller, Get, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AssistPlatformConfigViewDTO, PermissionENUM, UpdateAssistPlatformConfigDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { AssistConfigService } from '../services/assist-config.service';
import { AssistModelRegistryService, type AssistModelEntry } from '../services/assist-model-registry.service';

@ApiTags('Assist Config — Platform')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@ApiResponse({ status: 403, description: 'Forbidden.' })
@Controller('admin/assist-config')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistPlatformConfigController {
  constructor(
    private readonly svc: AssistConfigService,
    private readonly models: AssistModelRegistryService,
  ) {}

  @ApiOperation({ summary: 'Get platform-level Assist configuration (redacted — never echoes the API key)' })
  @ApiResponse({ status: 200, description: 'Platform config view.' })
  @Get()
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async get(): Promise<AssistPlatformConfigViewDTO> {
    return this.svc.getPlatformConfigView();
  }

  @ApiOperation({ summary: 'Update platform-level Assist configuration (provider, modelId, API key rotation)' })
  @ApiResponse({ status: 200, description: 'Updated platform config view.' })
  @Patch()
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async patch(
    @CurrentUser() user: RequestUser,
    @Body() body: UpdateAssistPlatformConfigDTO,
  ): Promise<AssistPlatformConfigViewDTO> {
    // Flatten platform-scoped permissions (organizationId === null) from the JWT into a
    // single PermissionENUM[] for the service's internal authz check.
    const flatPermissions: PermissionENUM[] = (user.userPermissions ?? [])
      .filter((entry) => entry.organizationId === null)
      .flatMap((entry) => entry.permissions ?? []);
    await this.svc.updatePlatformConfig(user.sub, flatPermissions, body);
    return this.svc.getPlatformConfigView();
  }

  @ApiOperation({ summary: 'List supported Assist models with pricing' })
  @ApiResponse({ status: 200, description: 'Model registry entries.' })
  @Get('models')
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async listModels(): Promise<AssistModelEntry[]> {
    return this.models.list();
  }

  @ApiOperation({ summary: 'List models available from a local Ollama instance' })
  @ApiResponse({ status: 200, description: 'Model names from Ollama /api/tags.' })
  @Get('ollama-models')
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async listOllamaModels(@Query('baseUrl') baseUrl = 'http://localhost:11434'): Promise<{ models: string[] }> {
    return this.svc.listOllamaModels(baseUrl);
  }
}
