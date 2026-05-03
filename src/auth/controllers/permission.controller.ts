import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Permission } from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('permissions')
@Controller('permissions')
@UseGuards(AccessTokenGuard)
export class PermissionController {
  constructor(private readonly service: RolesAndPermissionService) {}

  @Get()
  list(): Promise<Permission[]> {
    return this.service.listPermissions();
  }

  @Get(':permissionId')
  get(
    @Param('permissionId', ParseUUIDPipe) permissionId: string,
  ): Promise<Permission> {
    return this.service.getPermission(permissionId);
  }
}
