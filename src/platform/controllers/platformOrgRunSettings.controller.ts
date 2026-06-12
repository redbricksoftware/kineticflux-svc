import { Body, Controller, NotFoundException, Param, ParseUUIDPipe, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Organization, PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { UpdateOrgRunSettingsDTO } from '../dto/platformOrgRunSettings.dto.js';

@ApiTags('Platform — Org Run Settings')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('admin/organizations/:orgId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformOrgRunSettingsController {
  constructor(
    @InjectRepository(Organization, 'read')
    private readonly orgRead: Repository<Organization>,
    @InjectRepository(Organization)
    private readonly orgWrite: Repository<Organization>,
    private readonly events: KFEventEmitterV2,
  ) {}

  @Patch('run-settings')
  @ApiOperation({ summary: "Update an org's run-execution settings (platform admin only)." })
  @ApiOkResponse({ description: 'Settings updated; returns the updated Organization record.', type: Organization })
  async updateRunSettings(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: UpdateOrgRunSettingsDTO, @Req() req: PlatformRequest): Promise<Organization> {
    const org = await this.orgRead.findOne({ where: { organizationId: orgId } });

    if (!org) {
      throw new NotFoundException(`Organization ${orgId} not found`);
    }

    const patch: { runsMinScheduleIntervalSeconds?: number } = {};
    if (dto.runsMinScheduleIntervalSeconds !== undefined) {
      patch.runsMinScheduleIntervalSeconds = dto.runsMinScheduleIntervalSeconds;
    }

    // No-op if nothing to update.
    if (Object.keys(patch).length === 0) {
      return org;
    }

    await this.orgWrite.update({ organizationId: orgId }, patch);

    this.events.emit('organization.run_settings_updated', {
      organizationId: orgId,
      runsMinScheduleIntervalSeconds: dto.runsMinScheduleIntervalSeconds,
      updatedByUserId: req.user.sub,
    });

    const updated = await this.orgRead.findOne({ where: { organizationId: orgId } });
    return updated!;
  }
}
