import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CreateUserDTO,
  GrantPlatformRoleDTO,
  PermissionENUM,
  RoleMembership,
  UpdateUserDTO,
  UserSummaryDTO,
} from '@integrationbuilder/shared-dto';
import { RequirePermissions } from '../decorators/permissions.decorator';
import { AccessTokenGuard } from '../guards/accessToken.guard';
import { PermissionsRESTGuard } from '../guards/permissionsREST.guard';
import { AdminUserService } from '../services/adminUser.service';

@ApiTags('admin-users')
@Controller('admin/users')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AdminUserController {
  constructor(private readonly service: AdminUserService) {}

  @Get()
  @RequirePermissions([
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
  ])
  list(): Promise<UserSummaryDTO[]> {
    return this.service.list();
  }

  @Get(':userId')
  @RequirePermissions([
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
  ])
  get(@Param('userId', ParseUUIDPipe) userId: string): Promise<UserSummaryDTO> {
    return this.service.get(userId);
  }

  @Post()
  @RequirePermissions([
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
  ])
  create(@Body() dto: CreateUserDTO): Promise<UserSummaryDTO> {
    return this.service.create(dto);
  }

  @Patch(':userId')
  @RequirePermissions([
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
  ])
  update(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: UpdateUserDTO,
  ): Promise<UserSummaryDTO> {
    return this.service.update(userId, dto);
  }

  @Post(':userId/platform-role')
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  grantPlatformRole(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: GrantPlatformRoleDTO,
  ): Promise<RoleMembership> {
    return this.service.grantPlatformRole(userId, dto.roleENUM);
  }

  @Delete(':userId/platform-role/:roleMembershipId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  async revokePlatformRole(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Param('roleMembershipId', ParseUUIDPipe) roleMembershipId: string,
  ): Promise<void> {
    await this.service.revokePlatformRole(userId, roleMembershipId);
  }
}
