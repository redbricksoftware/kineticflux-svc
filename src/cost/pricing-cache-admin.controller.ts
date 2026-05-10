import { Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PricingCacheService } from './pricing-cache.service';

class PricingCacheRefreshResponseDTO {
  @ApiProperty({ description: 'Number of priced models in the live snapshot after refresh.', example: 3 })
  modelCount!: number;
}

@ApiTags('Pricing Cache — Admin')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks PLATFORM_ADMIN.' })
@Controller('admin/pricing-cache')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class PricingCacheAdminController {
  constructor(private readonly cache: PricingCacheService) {}

  @ApiOperation({
    summary: 'Force-refresh the pricing cache from token-svc.',
    description:
      'Triggers an out-of-band refresh of the in-process pricing snapshot. On success the live snapshot is replaced; on failure the previous snapshot is preserved (fail-stale). Requires PLATFORM_ADMIN.',
  })
  @ApiOkResponse({ type: PricingCacheRefreshResponseDTO, description: 'Refreshed snapshot summary.' })
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @HttpCode(200)
  @Post('refresh')
  async refresh(): Promise<PricingCacheRefreshResponseDTO> {
    await this.cache.forceRefresh();
    return { modelCount: this.cache.list().length };
  }
}
