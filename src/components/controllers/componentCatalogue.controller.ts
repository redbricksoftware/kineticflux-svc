import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { type ComponentManifestDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { ComponentService } from '../services/component.service.js';

/** For the pages of a platform administrator, who may belong to no organization. */
@ApiTags('Components')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks PLATFORM_ADMIN.' })
@Controller('admin/components')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentCatalogueController {
  constructor(private readonly componentService: ComponentService) {}

  @ApiOperation({
    summary: 'List all components of the platform',
    description: 'Returns the manifest of every registered component, without an organization. Cached for 5 minutes via Cache-Control. Requires PLATFORM_ADMIN.',
  })
  @ApiOkResponse({ description: 'Array of component manifests.', schema: { type: 'array', items: { type: 'object', additionalProperties: true } } })
  @Get()
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @Header('Cache-Control', 'private, max-age=300')
  list(): ReadonlyArray<ComponentManifestDTO> {
    return this.componentService.listManifests();
  }
}
