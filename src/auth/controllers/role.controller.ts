import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@integrationbuilder/shared-dto';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('roles')
@Controller('roles')
export class RoleController {
  // Phase 2 will add @UseGuards
  constructor(private readonly service: RolesAndPermissionService) {}

  @Get()
  list(): Promise<Role[]> {
    return this.service.listRoles();
  }

  @Get(':roleId')
  get(@Param('roleId', ParseUUIDPipe) roleId: string): Promise<Role> {
    return this.service.getRole(roleId);
  }
}
