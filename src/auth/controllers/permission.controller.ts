import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Permission } from '@integrationbuilder/shared-dto';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('permissions')
@Controller('permissions')
export class PermissionController {
  // Phase 2 will add @UseGuards
  constructor(private readonly service: RolesAndPermissionService) {}

  @Get()
  list(): Promise<Permission[]> {
    return this.service.listPermissions();
  }

  @Get(':permissionId')
  get(@Param('permissionId', ParseUUIDPipe) permissionId: string): Promise<Permission> {
    return this.service.getPermission(permissionId);
  }
}
