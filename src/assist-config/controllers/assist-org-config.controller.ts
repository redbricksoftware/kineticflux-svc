import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProperty, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AssistOrgConfigViewDTO, PermissionENUM, UpdateAssistOrgConfigDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AssistConfigService } from '../services/assist-config.service.js';
import { AssistModelRegistryService, type AssistModelEntry } from '../services/assist-model-registry.service.js';

class OllamaModelsResponseDTO {
  @ApiProperty({
    description: 'Model name list returned by the local Ollama instance (`/api/tags`).',
    example: ['llama3:8b', 'qwen2.5:7b'],
    type: [String],
  })
  models!: string[];
}

class AssistModelRegistryEntryDTO {
  @ApiProperty({ description: 'Curated model id used in API calls.', example: 'claude-opus-4-8', type: String })
  id!: string;

  @ApiProperty({ description: 'Human-readable label for the model dropdown.', example: 'Claude Opus 4.7', type: String })
  label!: string;

  @ApiProperty({ description: 'Input price per million tokens (USD), string-encoded numeric(12,6).', example: '15.000000', type: String })
  inputPricePerMTok!: string;

  @ApiProperty({ description: 'Output price per million tokens (USD), string-encoded numeric(12,6).', example: '75.000000', type: String })
  outputPricePerMTok!: string;
}

@ApiTags('Assist Config — Org')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks ASSIST_ORG_CONFIGURE in this org.' })
@ApiNotFoundResponse({ description: 'Organization not found or not visible.' })
@Controller('organizations/:orgId/assist-config')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AssistOrgConfigController {
  constructor(
    private readonly svc: AssistConfigService,
    private readonly models: AssistModelRegistryService,
  ) {}

  @ApiOperation({
    summary: 'Get the org-level Assist configuration.',
    description: 'Returns the redacted org Assist config view (mode, provider, modelId, hasApiKey flag, baseUrl, updatedAt). The API key itself is NEVER echoed. Requires ASSIST_ORG_CONFIGURE in the route org. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiOkResponse({ type: AssistOrgConfigViewDTO, description: 'Redacted org Assist config.' })
  @Get()
  @RequirePermissions([PermissionENUM.ASSIST_ORG_CONFIGURE, PermissionENUM.ASSIST_PLATFORM_CONFIGURE])
  async get(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<AssistOrgConfigViewDTO> {
    return this.svc.getOrgConfigView(orgId);
  }

  @ApiOperation({
    summary: 'Update the org-level Assist configuration.',
    description: [
      'Patches mode, provider, modelId, baseUrl, and/or rotates the encrypted API key on the org-scoped Assist config.',
      'Mode transitions are validated server-side per the Assist mode-transition matrix; upward transitions (e.g., DISABLED → ORG_KEY) require platform-level escalation in some cases.',
      'Provider/modelId/apiKey are honored only when the resulting mode is ORG_KEY.',
      'Send `apiKey` ONLY when rotating; otherwise omit it.',
      'Requires ASSIST_ORG_CONFIGURE in the route org.',
    ].join(' '),
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiBody({ type: UpdateAssistOrgConfigDTO })
  @ApiOkResponse({ type: AssistOrgConfigViewDTO, description: 'Updated org Assist config (redacted).' })
  @ApiBadRequestResponse({ description: 'Invalid mode transition or validation failure.' })
  @Patch()
  @RequirePermissions([PermissionENUM.ASSIST_ORG_CONFIGURE, PermissionENUM.ASSIST_PLATFORM_CONFIGURE])
  async patch(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser, @Body() body: UpdateAssistOrgConfigDTO): Promise<AssistOrgConfigViewDTO> {
    // Flatten the actor's effective permissions for THIS org. Include both
    // platform-level (organizationId === null) and entries matching this orgId.
    // The service uses these for validateModeTransition's PLATFORM_ADMIN escape
    // hatch (upward transitions) and for the ASSIST_ORG_CONFIGURE base perm.
    const actorPerms = (user.userPermissions ?? []).filter((e) => e.organizationId === null || e.organizationId === orgId).flatMap((e) => e.permissions);
    await this.svc.updateOrgConfig(orgId, user.sub, actorPerms, body);
    return this.svc.getOrgConfigView(orgId);
  }

  @ApiOperation({
    summary: 'Probe an Ollama instance for available models (org-scoped).',
    description: 'Performs a server-to-server GET against `<baseUrl>/api/tags` and returns the list of model names the Ollama server reports. Used while configuring the OLLAMA provider for this org. Requires ASSIST_ORG_CONFIGURE in the route org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiQuery({
    name: 'baseUrl',
    type: String,
    required: false,
    description: 'Ollama base URL. When omitted, returns an empty model list (no probe).',
  })
  @ApiOkResponse({ type: OllamaModelsResponseDTO, description: 'Model names returned by Ollama.' })
  @Get('ollama-models')
  @RequirePermissions([PermissionENUM.ASSIST_ORG_CONFIGURE, PermissionENUM.ASSIST_PLATFORM_CONFIGURE])
  async listOllamaModels(
    // ASMISC-11: default to '' (matching the platform controller) so the service
    // short-circuits to { models: [] } when no baseUrl is supplied — instead of
    // firing an assertPublicUrlAsync + DNS probe against a localhost default on
    // every config GET that omits the param.
    @Query('baseUrl') baseUrl = '',
  ): Promise<{ models: string[] }> {
    return this.svc.listOllamaModels(baseUrl);
  }

  @ApiOperation({
    summary: 'List supported Assist models with pricing (org-scoped).',
    description:
      'Returns the curated registry of model entries with per-million-token pricing, used to populate the model dropdown when an org configures its own Assist key. Identical catalog to the platform endpoint, but gated by ASSIST_ORG_CONFIGURE so org admins (not only platform admins) can read it. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiOkResponse({ type: [AssistModelRegistryEntryDTO], description: 'Curated model registry entries.' })
  @Get('models')
  @RequirePermissions([PermissionENUM.ASSIST_ORG_CONFIGURE, PermissionENUM.ASSIST_PLATFORM_CONFIGURE])
  listModels(): Promise<AssistModelEntry[]> {
    return Promise.resolve(this.models.list());
  }
}
