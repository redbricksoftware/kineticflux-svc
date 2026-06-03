import { ConflictException, Controller, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

@ApiTags('Platform — Flow Restore')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('admin/organizations/:orgId/flows/:flowId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformFlowRestoreController {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowRead: Repository<Flow>,
    @InjectRepository(Flow)
    private readonly flowWrite: Repository<Flow>,
    private readonly events: KFEventEmitterV2,
  ) {}

  @Post('restore')
  @HttpCode(200)
  @ApiOperation({ summary: 'Restore a soft-deleted flow.' })
  @ApiOkResponse({ description: 'Flow restored successfully.' })
  async restore(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Req() req: PlatformRequest): Promise<Flow> {
    // withDeleted() so we can find the soft-deleted flow to restore (deletedDate
    // is a @DeleteDateColumn — N3; without this the find auto-excludes it).
    const flow = await this.flowRead.createQueryBuilder('f').withDeleted().where('f.flowId = :flowId', { flowId }).andWhere('f.organizationId = :orgId', { orgId }).getOne();

    if (!flow) {
      throw new NotFoundException(`Flow ${flowId} not found in organization ${orgId}`);
    }

    if (flow.standardFields?.deletedDate == null) {
      throw new ConflictException(`Flow ${flowId} is not soft-deleted`);
    }

    // restore() clears the @DeleteDateColumn (deletedDate); a follow-up update
    // clears the deleter identity. (TypeORM's typed update can't set a
    // @DeleteDateColumn back to null — restore() is the idiomatic path.)
    await this.flowWrite.restore({ flowId, organizationId: orgId });
    await this.flowWrite.update({ flowId, organizationId: orgId }, { deletedByUserId: null });

    const restored = await this.flowRead.createQueryBuilder('f').where('f.flowId = :flowId', { flowId }).andWhere('f.organizationId = :orgId', { orgId }).getOne();

    this.events.emit('flow.restored', {
      flowId,
      organizationId: orgId,
      restoredByUserId: req.user.sub,
    });

    return restored!;
  }
}
