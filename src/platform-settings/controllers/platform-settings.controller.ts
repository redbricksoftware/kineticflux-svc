import { Body, Controller, Get, Param, Put, UseFilters, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { GlobalExceptionFilter } from '../../exception.filter';
import { PlatformSettingsService } from '../services/platform-settings.service';
import type { RequestUser } from '../../auth/decorators/user.decorator';

@ApiTags('Platform Settings')
@UseFilters(GlobalExceptionFilter)
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('admin/platform-settings')
export class PlatformSettingsController {
  constructor(private readonly svc: PlatformSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'List all platform settings' })
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  list() {
    return this.svc.list();
  }

  @Put(':key')
  @ApiOperation({ summary: 'Update a platform setting' })
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  update(
    @Param('key') key: string,
    @Body('value') value: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.svc.set(key, value, user.sub);
  }
}
