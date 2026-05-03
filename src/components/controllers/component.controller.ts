import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { ComponentManifestDTO } from '@integrationbuilder/shared-dto';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { ComponentService } from '../services/component.service';

@ApiTags('Components')
@Controller('organizations/:orgId/components')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentController {
  constructor(private readonly componentService: ComponentService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=300')
  list(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
  ): ReadonlyArray<ComponentManifestDTO> {
    return this.componentService.list(organizationId);
  }
}
