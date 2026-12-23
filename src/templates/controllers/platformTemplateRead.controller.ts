import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiPropertyOptional, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';
import { TemplateDetailDTO, TemplateRowDTO, TemplateScopeENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { TemplateService } from '../services/template.service.js';
import { buildTemplateCaller } from './buildTemplateCaller.js';
import type { AuthedRequest } from './buildTemplateCaller.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';
import { toTemplateDetailDTO, toTemplateRowDTO } from '../mappers/template.mapper.js';
import { ServesTemplates } from '../../flows/services/flowSecretsForReaders.js';

/**
 * Read-only controller for GET /templates and GET /templates/:templateId.
 *
 * Uses only AccessTokenGuard — PermissionsRESTGuard denies routes that carry
 * no @RequirePermissions metadata, so listing/getting templates (any authed
 * user) lives in its own controller scoped solely by AccessTokenGuard.
 */

export class ListTemplatesQueryDTO {
  @ApiPropertyOptional({
    description: 'Visibility scope filter. `ALL` returns both PLATFORM and ORG templates the caller can see.',
    enum: [...Object.values(TemplateScopeENUM), 'ALL'] as const,
  })
  @IsOptional()
  @IsEnum([...Object.values(TemplateScopeENUM), 'ALL'])
  scope?: TemplateScopeENUM | 'ALL';

  @ApiPropertyOptional({
    description: 'Filter to templates that have a Category with this exact name.',
    example: 'Communication',
    type: String,
  })
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional({
    description: 'When true, restrict the result to templates created by the calling user.',
    example: false,
    type: Boolean,
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  createdByMe?: boolean;

  @ApiPropertyOptional({
    description: 'When true, also include archived templates (default false).',
    example: false,
    type: Boolean,
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeArchived?: boolean;
}

@ApiTags('Templates')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ServesTemplates()
@Controller('templates')
@UseGuards(AccessTokenGuard)
// Auth-only (any authenticated user); intentionally no permission requirement.
@NoPermissionCheck()
export class PlatformTemplateReadController {
  constructor(private readonly service: TemplateService) {}

  @ApiOperation({
    summary: 'List templates visible to the caller',
    description: "Returns the union of PLATFORM templates and ORG templates owned by the caller's orgs, filtered by the optional query params. Available to any authenticated user.",
  })
  @ApiQuery({
    name: 'scope',
    required: false,
    enum: [...Object.values(TemplateScopeENUM), 'ALL'] as const,
    description: 'Visibility scope filter.',
  })
  @ApiQuery({ name: 'category', required: false, type: String, description: 'Filter to templates that have a Category with this exact name.' })
  @ApiQuery({ name: 'createdByMe', required: false, type: Boolean, description: 'Restrict to templates created by the calling user.' })
  @ApiQuery({ name: 'includeArchived', required: false, type: Boolean, description: 'Include archived templates.' })
  @ApiOkResponse({ type: [TemplateRowDTO], description: 'Array of template rows.' })
  @Get()
  async list(@Query() query: ListTemplatesQueryDTO, @Req() req: AuthedRequest): Promise<TemplateRowDTO[]> {
    const caller = buildTemplateCaller(req);
    const rows = await this.service.list(
      {
        scope: query.scope,
        categoryName: query.category,
        createdByMe: query.createdByMe,
        includeArchived: query.includeArchived,
      },
      caller,
    );
    return rows.map(toTemplateRowDTO);
  }

  @ApiOperation({
    summary: 'Get a template by id',
    description: 'Returns the template detail (including nodes/edges snapshots). 404 when not visible to the caller.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid', description: 'Template id.' })
  @ApiOkResponse({ type: TemplateDetailDTO, description: 'Template detail.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @Get(':templateId')
  async get(@Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return toTemplateDetailDTO(await this.service.get(templateId, caller));
  }
}
