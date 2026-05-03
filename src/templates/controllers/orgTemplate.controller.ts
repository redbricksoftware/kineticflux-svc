import {
  BadRequestException,
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
  Version,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  CreateTemplateDTO,
  PermissionENUM,
  TemplateDetailDTO,
  TemplateScopeENUM,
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
@Controller('organizations/:orgId/templates')
export class OrgTemplateController {
  constructor(private readonly service: TemplateService) {}

  @ApiOperation({ summary: 'Create a new ORG-scoped template' })
  @ApiResponse({ status: 201, description: 'Template created.' })
  @ApiResponse({ status: 400, description: 'Bad request.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @RequirePermissions(PermissionENUM.TEMPLATE_CREATE_ORG)
  @Version('1')
  @Post()
  async createOrg(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() body: CreateTemplateDTO,
    @Req() req: AuthedRequest,
  ): Promise<TemplateDetailDTO> {
    if (body.scope !== TemplateScopeENUM.ORG) {
      throw new BadRequestException('Body scope must be ORG for this route');
    }
    if (body.organizationId !== undefined && body.organizationId !== orgId) {
      throw new BadRequestException('body.organizationId must match path :orgId');
    }
    const caller = buildTemplateCaller(req);
    return (await this.service.create(
      { ...body, scope: TemplateScopeENUM.ORG, organizationId: orgId },
      caller,
    )) as unknown as TemplateDetailDTO;
  }
}
