import { Body, Controller, DefaultValuePipe, Get, HttpCode, HttpStatus, Param, ParseIntPipe, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { Flow, FlowVersionConflictDTO, FlowVersionDetailDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { withTriggerSecrets } from '../dto/flowWithTriggerSecrets.dto.js';
import { PublishFlowDTO } from '../dto/publishFlow.dto.js';
import { FlowVersionService } from '../services/flowVersion.service.js';
import { FlowService } from '../services/flow.service.js';
import { FlowLockService } from '../services/flowLock.service.js';

class UnlockBodyDTO {
  @ApiPropertyOptional({
    description: "When true, an admin can break another user's lock. When false (default), unlock only succeeds for the lock holder.",
    example: false,
    type: Boolean,
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

class FlowLockResponseDTO {
  @ApiProperty({ description: 'Whether the flow is currently locked', example: true, type: Boolean })
  isLocked!: boolean;

  @ApiProperty({ description: 'User holding the lock; null when unlocked', example: null, type: String, format: 'uuid', nullable: true })
  lockedByUserId!: string | null;

  @ApiProperty({ description: 'When the lock was acquired; null when unlocked', example: null, type: String, format: 'date-time', nullable: true })
  lockedAt!: Date | null;
}

@ApiTags('Flow Versions')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@Controller('organizations/:orgId/flows/:flowId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowVersionController {
  constructor(
    private readonly flowVersionService: FlowVersionService,
    private readonly flowService: FlowService,
    private readonly flowLockService: FlowLockService,
  ) {}

  // ─── Version list ─────────────────────────────────────────────────────────

  @Get('versions')
  @ApiOperation({
    summary: 'List versions for a flow',
    description: 'Returns flow versions in reverse-chronological order. For the next page pass the last `flowVersionId` of this one as `before`. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiQuery({ name: 'limit', type: Number, required: false, description: 'Max rows to return (default 50)' })
  @ApiQuery({ name: 'before', type: String, format: 'uuid', required: false, description: 'Return the versions older than this flowVersionId' })
  @ApiOkResponse({ description: 'Paginated envelope: { items: FlowVersionRowDTO[], hasMore: boolean }.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async listVersions(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('before', new ParseUUIDPipe({ optional: true })) before?: string,
  ) {
    return this.flowVersionService.listForFlow(organizationId, flowId, limit, before);
  }

  @Get('versions/:versionId')
  @ApiOperation({
    summary: 'Get a single flow version with its graph payload',
    description: 'Returns the version row plus the immutable graph snapshot (data). Used by the editor to load a prior version. Requires FLOW_READ. Without FLOW_EDIT the credentials written into the graph are shown as `[REDACTED]`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiParam({ name: 'versionId', type: String, format: 'uuid', description: 'Flow-version id' })
  @ApiOkResponse({ type: FlowVersionDetailDTO, description: 'The flow version including graph payload.' })
  @ApiNotFoundResponse({ description: 'Flow or version not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getVersion(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('versionId', ParseUUIDPipe) versionId: string) {
    return this.flowVersionService.findDetailScoped(organizationId, flowId, versionId);
  }

  // ─── Publish / revert ─────────────────────────────────────────────────────

  @Post('publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Publish the working draft as a new flow version',
    description:
      'Promotes the current draft to a new published FlowVersion and updates the flow.publishedVersionId pointer. Triggers follow the published graph from now on: a removed one is disabled, a changed one gets its new settings. Emits flow.published. A trigger that did not exist yet comes with its one-time `triggerSecrets`. The response lists `warnings`: mistakes that do not stop a flow from being published, such as a step that can never run or a trigger that is switched off. A schedule that cannot run is refused with 422, which names the step. Requires FLOW_PUBLISH.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: Flow, description: 'The flow with the updated publishedVersionId pointer.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @ApiConflictResponse({
    description:
      '`FLOW_VERSION_STALE`: the draft is not the version named by `expectedVersionId`, because somebody saved in between. `FLOW_LOCKED`: another person has the lock. Nothing was published. The body of the first is FlowVersionConflictDTO plus `updatedByName`.',
    type: FlowVersionConflictDTO,
  })
  @RequirePermissions(PermissionENUM.FLOW_PUBLISH)
  async publish(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser, @Body() body?: PublishFlowDTO) {
    const { triggerSecrets, ...result } = await this.flowService.publish(organizationId, flowId, user.sub, body?.expectedVersionId);
    return withTriggerSecrets(result, triggerSecrets);
  }

  @Post('revert/:flowVersionId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Revert the flow to a prior published version',
    description:
      "Repoints publishedVersionId at the given version and replaces the working draft with that version's graph. Reconciles Trigger rows against the reverted graph (a vertex the revert removes is disabled) and emits flow.reverted. When the reverted graph reintroduces a webhook/schedule vertex with no existing Trigger row, the response includes a one-time `triggerSecrets` map keyed by vertexId — capture immediately, never returned again. A version with a connection that is gone, or with a schedule that cannot run, is refused with 422, which names the step; so is one that was never live and lacks what publishing asks for. Requires FLOW_PUBLISH.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiParam({ name: 'flowVersionId', type: String, format: 'uuid', description: 'Flow-version id to revert to' })
  @ApiOkResponse({ type: Flow, description: 'The flow with the updated publishedVersionId pointer. `triggerSecrets` is omitted when the revert introduced no new trigger rows.' })
  @ApiConflictResponse({ description: '`FLOW_LOCKED`: another person has the lock.' })
  @ApiNotFoundResponse({ description: 'Flow or version not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_PUBLISH)
  async revert(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Param('flowVersionId', ParseUUIDPipe) flowVersionId: string, @CurrentUser() user: RequestUser) {
    const { triggerSecrets, ...result } = await this.flowService.revert(organizationId, flowId, flowVersionId, user.sub);
    return withTriggerSecrets(result, triggerSecrets);
  }

  // ─── Lock / unlock ────────────────────────────────────────────────────────

  @Post('lock')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Acquire the editor lock for a flow',
    description: 'Acquires an exclusive editor lock so other authors get a read-only view. Idempotent for the lock holder. Emits flow.locked. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: FlowLockResponseDTO, description: 'Lock state after the call.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @ApiConflictResponse({ description: 'Flow is already locked by another user.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async lock(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.flowLockService.lock(organizationId, flowId, user.sub);
  }

  @Post('unlock')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Release the editor lock for a flow',
    description: "Releases the editor lock. Pass force=true (admin only) to break another user's lock. Emits flow.unlocked. Requires FLOW_EDIT.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: FlowLockResponseDTO, description: 'Lock state after the call.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @ApiConflictResponse({ description: 'Lock is held by another user and force=false.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async unlock(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: UnlockBodyDTO, @CurrentUser() user: RequestUser) {
    return this.flowLockService.unlock(organizationId, flowId, user.sub, body.force ?? false);
  }
}
