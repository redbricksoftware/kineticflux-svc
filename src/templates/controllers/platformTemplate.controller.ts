import { BadRequestException, Body, Controller, Delete, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CreateTemplateDTO, HardDeleteConflictDTO, PatchTemplateDTO, PermissionENUM, TemplateDetailDTO, TemplateScopeENUM, UpdateTemplateDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { TemplateService } from '../services/template.service.js';
import { buildTemplateCaller } from './buildTemplateCaller.js';
import type { AuthedRequest } from './buildTemplateCaller.js';
import { toTemplateDetailDTO } from '../mappers/template.mapper.js';
import { SavedTemplateDetailDTO } from '../dto/savedTemplate.dto.js';
import { ServesTemplates } from '../../flows/services/flowSecretsForReaders.js';

@ApiTags('Templates')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@ServesTemplates()
@Controller('templates')
export class PlatformTemplateController {
  constructor(private readonly service: TemplateService) {}

  @ApiOperation({
    summary: 'Create a new PLATFORM-scoped template',
    description: 'Snapshots the source flow into a new PLATFORM-scoped Template visible to every org. Requires TEMPLATE_CREATE_PLATFORM. Body `scope` MUST be `PLATFORM`; `organizationId` must NOT be supplied.',
  })
  @ApiBody({ type: CreateTemplateDTO })
  @ApiCreatedResponse({ type: SavedTemplateDetailDTO, description: 'Template created.' })
  @ApiBadRequestResponse({ description: 'Validation failure, scope mismatch, or organizationId provided for a PLATFORM template.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_PLATFORM)
  @Post()
  async createPlatform(@Body() body: CreateTemplateDTO, @Req() req: AuthedRequest): Promise<SavedTemplateDetailDTO> {
    if (body.scope !== TemplateScopeENUM.PLATFORM) {
      throw new BadRequestException('Body scope must be PLATFORM for this route');
    }
    if (body.organizationId) {
      throw new BadRequestException('organizationId not allowed for PLATFORM-scoped templates');
    }
    const caller = buildTemplateCaller(req);
    const saved = await this.service.create({ ...body, scope: TemplateScopeENUM.PLATFORM, organizationId: undefined }, caller);
    return { ...toTemplateDetailDTO(saved), blankedFields: saved.blankedFields };
  }

  @ApiOperation({
    summary: 'Full-overwrite update of a template',
    description: 'Replaces the template body (re-snapshots from `sourceFlowId`) plus name/description/icon/gradient/AI fields and the categories assignment. Requires TEMPLATE_EDIT.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid', description: 'Template id.' })
  @ApiBody({ type: UpdateTemplateDTO })
  @ApiOkResponse({ type: SavedTemplateDetailDTO, description: 'Template updated.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Put(':templateId')
  async update(@Param('templateId', ParseUUIDPipe) templateId: string, @Body() body: UpdateTemplateDTO, @Req() req: AuthedRequest): Promise<SavedTemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    const saved = await this.service.update(templateId, body, caller);
    return { ...toTemplateDetailDTO(saved), blankedFields: saved.blankedFields };
  }

  @ApiOperation({
    summary: 'Partial metadata update of a template',
    description: 'Patches name/description/icon/gradient/AI fields and (optionally) categories. Field-clear semantics — pass `null` to clear a column; omit a field to leave it alone. Requires TEMPLATE_EDIT.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid', description: 'Template id.' })
  @ApiBody({ type: PatchTemplateDTO })
  @ApiOkResponse({ type: TemplateDetailDTO, description: 'Template patched.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Patch(':templateId')
  async patch(@Param('templateId', ParseUUIDPipe) templateId: string, @Body() body: PatchTemplateDTO, @Req() req: AuthedRequest): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return toTemplateDetailDTO(await this.service.patch(templateId, body, caller));
  }

  @ApiOperation({
    summary: 'Archive a template',
    description: 'Sets `status = ARCHIVED`; archived templates are hidden from default catalog queries. Requires TEMPLATE_EDIT.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid', description: 'Template id.' })
  @ApiOkResponse({ type: TemplateDetailDTO, description: 'Template archived.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Post(':templateId/archive')
  async archive(@Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return toTemplateDetailDTO(await this.service.archive(templateId, caller));
  }

  @ApiOperation({
    summary: 'Unarchive a template',
    description: 'Sets `status = ACTIVE` (un-archives). Requires TEMPLATE_EDIT.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid', description: 'Template id.' })
  @ApiOkResponse({ type: TemplateDetailDTO, description: 'Template unarchived.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_EDIT)
  @Post(':templateId/unarchive')
  async unarchive(@Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<TemplateDetailDTO> {
    const caller = buildTemplateCaller(req);
    return toTemplateDetailDTO(await this.service.unarchive(templateId, caller));
  }

  @ApiOperation({
    summary: 'Hard-delete a template',
    description: 'Removes the row entirely. Returns 409 (with the list of referencing flow ids) if any flow still references the template. Requires TEMPLATE_DELETE.',
  })
  @ApiParam({ name: 'templateId', type: String, format: 'uuid', description: 'Template id.' })
  @ApiNoContentResponse({ description: 'Template deleted.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @ApiConflictResponse({ type: HardDeleteConflictDTO, description: 'Template referenced by one or more flows.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_DELETE)
  @HttpCode(204)
  @Delete(':templateId')
  async delete(@Param('templateId', ParseUUIDPipe) templateId: string, @Req() req: AuthedRequest): Promise<void> {
    const caller = buildTemplateCaller(req);
    await this.service.delete(templateId, caller);
  }
}
