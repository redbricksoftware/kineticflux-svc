import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('roles')
@Controller('roles')
@UseGuards(AccessTokenGuard)
export class RoleController {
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
