import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Permission } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { RolesAndPermissionService } from '../services/rolesAndPermission.service';

@ApiTags('Permissions')
@ApiCookieAuth('jwt')
@Controller('permissions')
@UseGuards(AccessTokenGuard)
export class PermissionController {
  constructor(private readonly service: RolesAndPermissionService) {}

  @Get()
  @ApiOperation({
    summary: 'List all permissions',
    description: 'Returns the full permission catalog. Read-only and visible to any authenticated user.',
  })
  @ApiOkResponse({ type: Permission, isArray: true, description: 'All permissions in the system.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  list(): Promise<Permission[]> {
    return this.service.listPermissions();
  }

  @Get(':permissionId')
  @ApiOperation({
    summary: 'Get a permission by ID',
    description: 'Returns a single permission. Read-only and visible to any authenticated user.',
  })
  @ApiParam({ name: 'permissionId', type: String, format: 'uuid', description: 'UUID of the permission to fetch.' })
  @ApiOkResponse({ type: Permission, description: 'The requested permission.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiNotFoundResponse({ description: 'No permission with the given ID.' })
  get(@Param('permissionId', ParseUUIDPipe) permissionId: string): Promise<Permission> {
    return this.service.getPermission(permissionId);
  }
}
