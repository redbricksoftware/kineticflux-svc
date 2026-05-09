import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Flow, FlowVersionDetailDTO, FlowVersionRowDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { FlowVersionService } from '../services/flowVersion.service';
import { FlowService } from '../services/flow.service';
import { FlowLockService } from '../services/flowLock.service';

class UnlockBodyDTO {
  @ApiPropertyOptional({
    description: 'When true, an admin can break another user\'s lock. When false (default), unlock only succeeds for the lock holder.',
    example: false,
    type: Boolean,
  })
  force?: boolean;
}

class FlowLockResponseDTO {
  @ApiProperty({ description: 'Whether the flow is currently locked', example: true, type: Boolean })
  isLocked: boolean;

  @ApiProperty({ description: 'User holding the lock; null when unlocked', example: null, type: String, format: 'uuid', nullable: true })
  lockedByUserId: string | null;

  @ApiProperty({ description: 'When the lock was acquired; null when unlocked', example: null, type: String, format: 'date-time', nullable: true })
  lockedAt: Date | null;
}

@ApiTags('Flow Versions')
@ApiCookieAuth('jwt')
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
    description: 'Returns flow versions in reverse-chronological order. Use `before` for cursor pagination on enqueuedAt. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiQuery({ name: 'limit', type: Number, required: false, description: 'Max rows to return (default 50)' })
  @ApiQuery({ name: 'before', type: String, required: false, description: 'Return rows older than this ISO 8601 timestamp (cursor)' })
  @ApiOkResponse({ type: [FlowVersionRowDTO], description: 'List of flow-version rows.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async listVersions(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('before') before?: string,
  ) {
    return this.flowVersionService.listForFlow(organizationId, flowId, limit, before);
  }

  @Get('versions/:versionId')
  @ApiOperation({
    summary: 'Get a single flow version with its graph payload',
    description: 'Returns the version row plus the immutable graph snapshot (data). Used by the editor to load a prior version. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiParam({ name: 'versionId', type: String, format: 'uuid', description: 'Flow-version id' })
  @ApiOkResponse({ type: FlowVersionDetailDTO, description: 'The flow version including graph payload.' })
  @ApiNotFoundResponse({ description: 'Flow or version not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getVersion(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    return this.flowVersionService.findDetailScoped(organizationId, flowId, versionId);
  }

  // ─── Publish / revert ─────────────────────────────────────────────────────

  @Post('publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Publish the working draft as a new flow version',
    description: 'Promotes the current draft to a new published FlowVersion and updates the flow.publishedVersionId pointer. Emits flow.published. Requires FLOW_PUBLISH.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: Flow, description: 'The flow with the updated publishedVersionId pointer.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @ApiConflictResponse({ description: 'No draft to publish or flow is in a state that disallows publishing.' })
  @RequirePermissions(PermissionENUM.FLOW_PUBLISH)
  async publish(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.publish(organizationId, flowId, user.sub);
  }

  @Post('revert/:flowVersionId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Revert the flow to a prior published version',
    description: 'Repoints publishedVersionId at the given version and replaces the working draft with that version\'s graph. Emits flow.reverted. Requires FLOW_PUBLISH.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiParam({ name: 'flowVersionId', type: String, format: 'uuid', description: 'Flow-version id to revert to' })
  @ApiOkResponse({ type: Flow, description: 'The flow with the updated publishedVersionId pointer.' })
  @ApiNotFoundResponse({ description: 'Flow or version not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_PUBLISH)
  async revert(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('flowVersionId', ParseUUIDPipe) flowVersionId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.revert(organizationId, flowId, flowVersionId, user.sub);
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
  async lock(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowLockService.lock(organizationId, flowId, user.sub);
  }

  @Post('unlock')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Release the editor lock for a flow',
    description: 'Releases the editor lock. Pass force=true (admin only) to break another user\'s lock. Emits flow.unlocked. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: FlowLockResponseDTO, description: 'Lock state after the call.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @ApiConflictResponse({ description: 'Lock is held by another user and force=false.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async unlock(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: UnlockBodyDTO,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowLockService.unlock(organizationId, flowId, user.sub, body.force ?? false);
  }
}
