import { Body, Controller, Get, Patch, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AssistPlatformConfigViewDTO, PermissionENUM, UpdateAssistPlatformConfigDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { AssistConfigService } from '../services/assist-config.service';
import { AssistModelRegistryService, type AssistModelEntry } from '../services/assist-model-registry.service';

class AssistModelEntryDTO {
  @ApiProperty({ description: 'Provider this model entry belongs to.', example: 'ANTHROPIC', type: String })
  provider!: string;

  @ApiProperty({ description: 'Curated model id used in API calls.', example: 'claude-opus-4-7', type: String })
  modelId!: string;

  @ApiProperty({ description: 'Human-readable label for UI.', example: 'Claude Opus 4.7', type: String })
  label!: string;

  @ApiProperty({ description: 'Input price per million tokens (USD).', example: 15, type: Number })
  inputPerMTok!: number;

  @ApiProperty({ description: 'Output price per million tokens (USD).', example: 75, type: Number })
  outputPerMTok!: number;

  @ApiProperty({ description: 'Cache write (5m) price per million tokens (USD).', example: 18.75, type: Number })
  cacheWritePerMTok!: number;

  @ApiProperty({ description: 'Cache read price per million tokens (USD).', example: 1.5, type: Number })
  cacheReadPerMTok!: number;
}

class OllamaModelsResponseDTO {
  @ApiProperty({
    description: 'Model name list returned by the local Ollama instance (`/api/tags`).',
    example: ['llama3:8b', 'qwen2.5:7b'],
    type: [String],
  })
  models!: string[];
}

@ApiTags('Assist Config — Platform')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks ASSIST_PLATFORM_CONFIGURE.' })
@Controller('admin/assist-config')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistPlatformConfigController {
  constructor(
    private readonly svc: AssistConfigService,
    private readonly models: AssistModelRegistryService,
  ) {}

  @ApiOperation({
    summary: 'Get the platform-level Assist configuration.',
    description:
      'Returns the redacted platform Assist config view (provider, modelId, hasApiKey flag, baseUrl, updatedAt). The API key itself is NEVER echoed. Requires platform-scope ASSIST_PLATFORM_CONFIGURE.',
  })
  @ApiOkResponse({ type: AssistPlatformConfigViewDTO, description: 'Redacted platform Assist config.' })
  @Get()
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async get(): Promise<AssistPlatformConfigViewDTO> {
    return this.svc.getPlatformConfigView();
  }

  @ApiOperation({
    summary: 'Update the platform-level Assist configuration.',
    description:
      'Patches provider, modelId, baseUrl, and/or rotates the encrypted API key. Send `apiKey` ONLY when rotating; otherwise omit it. Returns the redacted view. Requires platform-scope ASSIST_PLATFORM_CONFIGURE. Emits an audit event recording the rotation status.',
  })
  @ApiBody({ type: UpdateAssistPlatformConfigDTO })
  @ApiOkResponse({ type: AssistPlatformConfigViewDTO, description: 'Updated platform Assist config (redacted).' })
  @ApiBadRequestResponse({ description: 'Validation failed (invalid provider, modelId too long, etc.).' })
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

  @ApiOperation({
    summary: 'List supported Assist models with pricing.',
    description:
      'Returns the curated registry of provider/model entries with per-million-token pricing. Used to populate the model dropdowns in the platform admin UI. Requires platform-scope ASSIST_PLATFORM_CONFIGURE.',
  })
  @ApiOkResponse({ type: [AssistModelEntryDTO], description: 'Curated model registry entries.' })
  @Get('models')
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async listModels(): Promise<AssistModelEntry[]> {
    return this.models.list();
  }

  @ApiOperation({
    summary: 'Probe an Ollama instance for available models.',
    description:
      'Performs a server-to-server GET against `<baseUrl>/api/tags` and returns the list of model names the Ollama server reports. Useful while configuring the OLLAMA provider. Requires platform-scope ASSIST_PLATFORM_CONFIGURE.',
  })
  @ApiQuery({
    name: 'baseUrl',
    type: String,
    required: false,
    description: 'Ollama base URL. Defaults to http://localhost:11434.',
  })
  @ApiOkResponse({ type: OllamaModelsResponseDTO, description: 'Model names returned by Ollama.' })
  @Get('ollama-models')
  @RequirePermissions(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)
  async listOllamaModels(@Query('baseUrl') baseUrl = 'http://localhost:11434'): Promise<{ models: string[] }> {
    return this.svc.listOllamaModels(baseUrl);
  }
}
