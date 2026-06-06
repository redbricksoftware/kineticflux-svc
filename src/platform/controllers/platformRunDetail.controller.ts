import { Controller, Get, Param, ParseUUIDPipe, Req, UseGuards, Version } from '@nestjs/common';
import { ApiBearerAuth, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformRunDetailDTO } from '../dto/platformRunDetail.dto.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformRunsService } from '../services/platformRuns.service.js';
import { withPlatformContext } from '../helpers/withPlatformContext.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

/**
 * GET /platform/runs/:flowRunId — cross-org single-run detail for Platform Admin.
 *
 * ROUTE-COLLISION NOTE: This controller is registered in platform.module.ts AFTER
 * PlatformRunsController (which owns `GET /platform/runs/failed`). NestJS registers
 * routes in controller-array order, so the literal `/failed` route takes priority
 * over the `:flowRunId` param route. ParseUUIDPipe provides belt-and-suspenders:
 * `failed` is not a valid UUID and would 400 at the pipe before reaching this
 * handler, making accidental overlap structurally impossible.
 */
@ApiTags('Platform — Runs')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Not Authorized.' })
@Controller('platform/runs')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformRunDetailController {
  constructor(private readonly svc: PlatformRunsService) {}

  @Get(':flowRunId')
  @Version('1')
  @ApiOperation({ summary: 'Fetch a single run detail across all orgs (PLATFORM_ADMIN).' })
  @ApiOkResponse({ type: PlatformRunDetailDTO, description: 'Run detail.' })
  @ApiNotFoundResponse({ description: 'Run not found.' })
  get(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Req() req: PlatformRequest): Promise<PlatformRunDetailDTO> {
    return withPlatformContext({ actorUserId: req.user.sub, actorRole: req.platformRole }, () => this.svc.getRunDetail(flowRunId));
  }
}
