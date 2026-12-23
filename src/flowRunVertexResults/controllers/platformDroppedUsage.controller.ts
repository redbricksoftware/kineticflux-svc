import { BadRequestException, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageAggregateRowDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { AuditPlatformAccess } from '../../platform/decorators/auditPlatformAccess.decorator.js';
import { PlatformAdminGuard } from '../../platform/guards/platformAdmin.guard.js';
import { ListUnresolvedDroppedUsageDTO, UnresolvedDroppedUsagePageDTO } from '../dto/unresolvedDroppedUsage.dto.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';
import { DroppedUsageSourceENUM } from '../enums/droppedUsageSource.enum.js';

/**
 * GET /admin/metering/dropped-usage
 *
 * Cross-org rollup of unbillable (dropped) LLM usage, grouped by
 * org/flow/component over a time window. Platform-admin only — the per-run
 * view (`FlowRunVertexResultsController.droppedUsageList`, FLOW_READ) is the
 * org-scoped counterpart.
 */
@ApiTags('Platform — Metering')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('admin/metering')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformDroppedUsageController {
  constructor(private readonly svc: DroppedLlmUsageService) {}

  @ApiOperation({ summary: 'Aggregate dropped (unbillable) LLM usage by org/flow/component/source over a time window' })
  @ApiResponse({ status: 200, description: 'Array of DroppedLlmUsageAggregateRowDTO ordered by droppedCount DESC.' })
  @ApiResponse({ status: 400, description: 'from/to must be valid ISO-8601 dates; source must be a known DroppedUsageSourceENUM value.' })
  @Get('dropped-usage')
  aggregate(@Query('from') from: string, @Query('to') to: string, @Query('orgId') orgId?: string, @Query('source') source?: string): Promise<DroppedLlmUsageAggregateRowDTO[]> {
    const fromD = new Date(from);
    const toD = new Date(to);
    if (Number.isNaN(fromD.getTime())) throw new BadRequestException('from must be a valid ISO-8601 date');
    if (Number.isNaN(toD.getTime())) throw new BadRequestException('to must be a valid ISO-8601 date');
    if (source !== undefined && !Object.values(DroppedUsageSourceENUM).includes(source as DroppedUsageSourceENUM)) {
      throw new BadRequestException(`source must be one of ${Object.values(DroppedUsageSourceENUM).join(', ')}`);
    }
    return this.svc.aggregate(fromD, toD, orgId, source as DroppedUsageSourceENUM | undefined);
  }

  @ApiOperation({ summary: 'List the usage submissions that token-svc did not take and that are still open, newest first' })
  @ApiResponse({ status: 200, type: UnresolvedDroppedUsagePageDTO })
  @Get('dropped-usage/unresolved')
  listUnresolved(@Query() { limit, cursor, orgId }: ListUnresolvedDroppedUsageDTO): Promise<UnresolvedDroppedUsagePageDTO> {
    return this.svc.listUnresolved(limit, cursor, orgId);
  }

  @ApiOperation({ summary: 'Replay a TOKEN_SVC_REJECT dropped record to token-svc after the catalog is fixed' })
  @ApiResponse({
    status: 200,
    description:
      '{ resolved: true, usageEventId }. usageEventId is null when a connector-usage replay was accepted but minted no event ' + '(token-svc answers { skipped: true } when connector metering is off for the org) — the record is resolved either way.',
  })
  @ApiResponse({ status: 400, description: 'Record is not a TOKEN_SVC_REJECT / has no body.' })
  @ApiResponse({ status: 404, description: 'Dropped record not found.' })
  @ApiResponse({ status: 409, description: 'Record already resolved.' })
  @AuditPlatformAccess({ action: 'metering.record_replayed', targetResourceType: 'dropped_llm_usage', targetResourceIdParam: 'id' })
  @HttpCode(200)
  @Post('dropped-usage/:id/replay')
  replay(@Param('id', new ParseUUIDPipe()) id: string): Promise<{ resolved: true; usageEventId: string | null }> {
    return this.svc.replayRejection(id);
  }
}
