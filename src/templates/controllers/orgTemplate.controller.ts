import { BadRequestException, Body, Controller, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CreateTemplateDTO, PermissionENUM, TemplateScopeENUM } from '@kineticflux/shared-dto';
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
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@ServesTemplates()
@Controller('organizations/:orgId/templates')
export class OrgTemplateController {
  constructor(private readonly service: TemplateService) {}

  @ApiOperation({
    summary: 'Create a new ORG-scoped template',
    description: 'Snapshots the source flow into a new ORG-scoped Template row owned by `:orgId`. Requires TEMPLATE_CREATE_ORG. The body `scope` MUST be `ORG`; if `body.organizationId` is supplied it must equal the path `:orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiBody({ type: CreateTemplateDTO })
  @ApiCreatedResponse({ type: SavedTemplateDetailDTO, description: 'Template created.' })
  @ApiBadRequestResponse({ description: 'Validation failure, body scope mismatch, or org id mismatch.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @Post()
  async createOrg(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: CreateTemplateDTO, @Req() req: AuthedRequest): Promise<SavedTemplateDetailDTO> {
    if (body.scope !== TemplateScopeENUM.ORG) {
      throw new BadRequestException('Body scope must be ORG for this route');
    }
    if (body.organizationId !== undefined && body.organizationId !== orgId) {
      throw new BadRequestException('body.organizationId must match path :orgId');
    }
    const caller = buildTemplateCaller(req);
    const saved = await this.service.create({ ...body, scope: TemplateScopeENUM.ORG, organizationId: orgId }, caller);
    return { ...toTemplateDetailDTO(saved), blankedFields: saved.blankedFields };
  }
}
