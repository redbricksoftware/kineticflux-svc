import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, UseGuards, Version } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { ComponentService } from '../services/component.service';
import { LoadOptionsService, type LoadedOption } from '../services/loadOptions.service';

interface InvokeLoadOptionsBody {
  inputs: Record<string, unknown>;
}

@ApiTags('Components')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@Controller('organizations/:orgId/components')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentController {
  constructor(
    private readonly componentService: ComponentService,
    private readonly loadOptionsService: LoadOptionsService,
  ) {}

  @ApiOperation({ summary: 'List all available components' })
  @ApiResponse({ status: 200, description: 'Array of component manifests.' })
  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=300')
  @Version('1')
  list(@Param('orgId', ParseUUIDPipe) organizationId: string): ReadonlyArray<ComponentManifestDTO> {
    return this.componentService.list(organizationId);
  }

  @ApiOperation({ summary: 'Fetch dynamic options for a loadable dropdown input' })
  @ApiResponse({ status: 200, description: 'Options array for the named input.' })
  @ApiResponse({ status: 400, description: 'Unknown component / input, or activeWhen mismatch.' })
  @Post(':componentName/inputs/:inputName/options')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @Version('1')
  async invokeLoadOptions(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('componentName') componentName: string,
    @Param('inputName') inputName: string,
    @Body() body: InvokeLoadOptionsBody,
  ): Promise<{ options: LoadedOption[] }> {
    return this.loadOptionsService.invoke(organizationId, componentName, inputName, body.inputs ?? {});
  }
}
