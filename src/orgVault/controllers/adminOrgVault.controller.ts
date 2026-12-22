import { Controller, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { WorksWithoutRedis } from '../../shared/guards/rateLimit.guard.js';
import { OrgVaultService } from '../services/orgVault.service.js';

@ApiTags('Admin – OrgVault')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Caller is not a PLATFORM_ADMIN.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('admin/organizations/:orgId/vault')
export class AdminOrgVaultController {
  constructor(private readonly orgVaultService: OrgVaultService) {}

  @Post('lock')
  @WorksWithoutRedis()
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @ApiOperation({
    summary: 'Lock an org vault (platform admin)',
    description:
      'Secrets cannot be read on any server any more, and flows that use secrets cannot start. ' +
      'A run in progress may use secrets until it ends, but only if auto-unseal is on. With auto-unseal off it fails at its next encrypted secret. Works while Redis is down. ' +
      'Only the org admin can unlock via /verify-token — the platform admin cannot unlock. ' +
      'Idempotent — returns 200 if already locked. Requires PLATFORM_ADMIN.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Target organization id.' })
  @ApiOkResponse({ description: '{ status: "LOCKED" }' })
  async lock(@Param('orgId', ParseUUIDPipe) orgId: string, @Req() req: Request) {
    const actorId = (req.user as { sub: string })?.sub ?? 'unknown';
    return this.orgVaultService.adminLock(orgId, actorId);
  }
}
