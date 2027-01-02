import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { IsRead } from '../../platform/decorators/isRead.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { ComponentService } from '../services/component.service.js';
import type { CatalogOption } from '../../catalog/catalog.js';
import { LoadOptionsService } from '../services/loadOptions.service.js';

interface InvokeLoadOptionsBody {
  inputs: Record<string, unknown>;
}

@ApiTags('Components')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this org.' })
@Controller('organizations/:orgId/components')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentController {
  constructor(
    private readonly componentService: ComponentService,
    private readonly loadOptionsService: LoadOptionsService,
  ) {}

  @ApiOperation({
    summary: 'List all available components',
    description: 'Returns the manifest of every registered component visible to this org (filtered by org-scoped allow/deny lists when configured). Cached for 5 minutes via Cache-Control. Requires FLOW_READ on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({
    description: 'Array of component manifests.',
    schema: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
    },
  })
  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=300')
  list(@Param('orgId', ParseUUIDPipe) organizationId: string): ReadonlyArray<ComponentManifestDTO> {
    return this.componentService.list(organizationId);
  }

  @ApiOperation({
    summary: 'Fetch dynamic options for a loadable dropdown input',
    description:
      "Invokes the named component's `loadOptions` resolver for a specific input, using the partially-filled inputs in the body to compute filtered options (e.g. dependent dropdowns where the second list depends on the first selection). Requires FLOW_EDIT on the org.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'componentName', type: String, description: 'Manifest component id.' })
  @ApiParam({ name: 'inputName', type: String, description: 'Input name on that component.' })
  @ApiBody({
    description: 'Current partially-filled input values used to scope the option lookup.',
    schema: {
      type: 'object',
      properties: {
        inputs: { type: 'object', additionalProperties: true },
      },
      required: ['inputs'],
    },
  })
  @ApiOkResponse({
    description: 'Options array for the named input.',
    schema: {
      type: 'object',
      properties: {
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['label', 'value'],
          },
        },
      },
      required: ['options'],
    },
  })
  @ApiBadRequestResponse({ description: 'Unknown component / input, or activeWhen mismatch.' })
  @Post(':componentName/inputs/:inputName/options')
  @IsRead()
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async invokeLoadOptions(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('componentName') componentName: string, @Param('inputName') inputName: string, @Body() body: InvokeLoadOptionsBody): Promise<{ options: CatalogOption[] }> {
    return this.loadOptionsService.invoke(organizationId, componentName, inputName, body.inputs ?? {});
  }
}
