import { Body, Controller, Delete, Get, HttpCode, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ComponentAIMetadataRowDTO, PermissionENUM, UpsertComponentAIMetadataDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ComponentAIMetadataService } from '../services/component-ai-metadata.service.js';
import { ParseComponentIdPipe } from '../pipes/parse-component-id.pipe.js';

@ApiTags('Component AI Metadata')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks PLATFORM_ADMIN.' })
@Controller('admin/component-ai-metadata')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentAIMetadataController {
  constructor(private readonly service: ComponentAIMetadataService) {}

  @Get()
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({
    summary: 'List effective AI metadata for every registered component',
    description: 'Joins the runner manifest with the DB-stored AI metadata table; returns one row per known componentId plus orphan rows for DB entries whose componentId is no longer registered. Requires PLATFORM_ADMIN.',
  })
  @ApiOkResponse({ type: [ComponentAIMetadataRowDTO], description: 'Array of effective metadata rows.' })
  list(): Promise<ComponentAIMetadataRowDTO[]> {
    return this.service.list();
  }

  @Get(':componentId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({
    summary: 'Get effective AI metadata for one component',
    description: 'Returns the effective AI summary/notes for the given componentId (DB value when set, otherwise manifest, otherwise null). Requires PLATFORM_ADMIN.',
  })
  @ApiParam({ name: 'componentId', type: String, description: 'Manifest component id.' })
  @ApiOkResponse({ type: ComponentAIMetadataRowDTO, description: 'Effective metadata row.' })
  @ApiNotFoundResponse({ description: 'No manifest entry and no DB row for this componentId.' })
  get(@Param('componentId', ParseComponentIdPipe) componentId: string): Promise<ComponentAIMetadataRowDTO> {
    return this.service.get(componentId);
  }

  @Put(':componentId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({
    summary: 'Upsert AI metadata override for a component',
    description:
      'Writes (or updates) the DB row that overrides the manifest defaults for `aiSummary` and `aiSystemPromptNotes`. Pass a field as `null` to clear it; omit a field to leave the existing override unchanged. Requires PLATFORM_ADMIN. Emits `componentAIMetadata.upserted`.',
  })
  @ApiParam({ name: 'componentId', type: String, description: 'Manifest component id.' })
  @ApiBody({ type: UpsertComponentAIMetadataDTO })
  @ApiOkResponse({ type: ComponentAIMetadataRowDTO, description: 'Effective metadata after the upsert.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  upsert(@Param('componentId', ParseComponentIdPipe) componentId: string, @Body() body: UpsertComponentAIMetadataDTO, @CurrentUser() user: RequestUser): Promise<ComponentAIMetadataRowDTO> {
    return this.service.upsert(componentId, body, user.sub);
  }

  @Delete(':componentId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove the AI metadata override for a component',
    description: 'Deletes the DB row, falling back to manifest values for both fields. Requires PLATFORM_ADMIN. Emits `componentAIMetadata.removed`.',
  })
  @ApiParam({ name: 'componentId', type: String, description: 'Manifest component id.' })
  @ApiNoContentResponse({ description: 'Override row removed (or never existed).' })
  async remove(@Param('componentId', ParseComponentIdPipe) componentId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.service.remove(componentId, user.sub);
  }
}
