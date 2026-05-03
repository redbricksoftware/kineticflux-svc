import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';
import { TemplateDetailDTO, TemplateRowDTO, TemplateScopeENUM } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { TemplateService } from '../services/template.service';
import { buildTemplateCaller } from './buildTemplateCaller';
import type { AuthedRequest } from './buildTemplateCaller';

/**
 * Read-only controller for GET /templates and GET /templates/:templateId.
 *
 * Uses only AccessTokenGuard — PermissionsRESTGuard denies routes that carry
 * no @RequirePermissions metadata, so listing/getting templates (any authed
 * user) lives in its own controller scoped solely by AccessTokenGuard.
 */

export class ListTemplatesQueryDTO {
  @IsOptional()
  @IsEnum([...Object.values(TemplateScopeENUM), 'ALL'])
  scope?: TemplateScopeENUM | 'ALL';

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  createdByMe?: boolean;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeArchived?: boolean;
}

@ApiTags('Templates')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@Controller('templates')
@UseGuards(AccessTokenGuard)
export class PlatformTemplateReadController {
  constructor(private readonly service: TemplateService) {}

  @ApiOperation({ summary: 'List templates visible to the caller' })
  @ApiResponse({ status: 200, description: 'Array of template rows.' })
  @Get()
  async list(
    @Query() query: ListTemplatesQueryDTO,
    @Req() req: AuthedRequest,
  ): Promise<TemplateRowDTO[]> {
    const caller = buildTemplateCaller(req);
    return (await this.service.list(
      {
        scope: query.scope,
        categoryName: query.category,
        createdByMe: query.createdByMe,
        includeArchived: query.includeArchived,
      },
      caller,
    )) as unknown as TemplateRowDTO[];
  }

  @ApiOperation({ summary: 'Get a template by ID' })
  @ApiResponse({ status: 200, description: 'Template detail.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  @Get(':templateId')
  async get(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return (await this.service.get(templateId, caller)) as unknown as TemplateDetailDTO;
  }
}
