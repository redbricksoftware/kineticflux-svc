import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
  Version,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  CreateTemplateDTO,
  PatchTemplateDTO,
  PermissionENUM,
  TemplateDetailDTO,
  TemplateScopeENUM,
  UpdateTemplateDTO,
} from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { TemplateService } from '../services/template.service';
import { buildTemplateCaller } from './buildTemplateCaller';
import type { AuthedRequest } from './buildTemplateCaller';

@ApiTags('Templates')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('templates')
export class PlatformTemplateController {
  constructor(private readonly service: TemplateService) {}

  @ApiOperation({ summary: 'Create a new PLATFORM-scoped template' })
  @ApiResponse({ status: 201, description: 'Template created.' })
  @ApiResponse({ status: 400, description: 'Bad request.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_PLATFORM)
  @Version('1')
  @Post()
  async createPlatform(
    @Body() body: CreateTemplateDTO,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    if (body.scope !== TemplateScopeENUM.PLATFORM) {
      throw new BadRequestException('Body scope must be PLATFORM for this route');
    }
    if (body.organizationId) {
      throw new BadRequestException('organizationId not allowed for PLATFORM-scoped templates');
    }
    const caller = buildTemplateCaller(req);
    return (await this.service.create(
      { ...body, scope: TemplateScopeENUM.PLATFORM, organizationId: undefined },
      caller,
    )) as unknown as TemplateDetailDTO;
  }

  @ApiOperation({ summary: 'Full-overwrite update of a template' })
  @ApiResponse({ status: 200, description: 'Template updated.' })
  @ApiResponse({ status: 400, description: 'Bad request.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Version('1')
  @Put(':templateId')
  async update(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Body() body: UpdateTemplateDTO,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return (await this.service.update(templateId, body, caller)) as unknown as TemplateDetailDTO;
  }

  @ApiOperation({ summary: 'Partial metadata update of a template' })
  @ApiResponse({ status: 200, description: 'Template patched.' })
  @ApiResponse({ status: 400, description: 'Bad request.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Version('1')
  @Patch(':templateId')
  async patch(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Body() body: PatchTemplateDTO,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return (await this.service.patch(templateId, body, caller)) as unknown as TemplateDetailDTO;
  }

  @ApiOperation({ summary: 'Archive a template' })
  @ApiResponse({ status: 200, description: 'Template archived.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Version('1')
  @Post(':templateId/archive')
  async archive(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return (await this.service.archive(templateId, caller)) as unknown as TemplateDetailDTO;
  }

  @ApiOperation({ summary: 'Unarchive a template' })
  @ApiResponse({ status: 200, description: 'Template unarchived.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Version('1')
  @Post(':templateId/unarchive')
  async unarchive(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return (await this.service.unarchive(templateId, caller)) as unknown as TemplateDetailDTO;
  }

  @ApiOperation({ summary: 'Hard-delete a template (409 if referenced by flows)' })
  @ApiResponse({ status: 204, description: 'Template deleted.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  @ApiResponse({ status: 409, description: 'Template referenced by one or more flows.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_DELETE)
  @Version('1')
  @HttpCode(204)
  @Delete(':templateId')
  async delete(
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Req() req: AuthedRequest,
  ): Promise<void> {
    const caller = buildTemplateCaller(req);
    await this.service.delete(templateId, caller);
  }
}
