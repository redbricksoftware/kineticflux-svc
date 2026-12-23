import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { type ComponentManifestDTO, CreateFlowDTO, Flow, FlowRowDTO, FlowVersionConflictDTO, PermissionENUM, UpdateFlowDTO, type FlowGraph, type FlowInterfaceDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import type { ActingRequest } from '../../auth/services/permission-evaluator.js';
import { graphForReader } from '../services/flowSecretsForReaders.js';
import { FlowService } from '../services/flow.service.js';
import { FlowWithTriggerSecretsDTO, withTriggerSecrets } from '../dto/flowWithTriggerSecrets.dto.js';

@ApiTags('Flows')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@Controller('organizations/:orgId/flows')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowController {
  constructor(
    private readonly flowService: FlowService,
    @Inject(COMPONENT_MANIFESTS_TOKEN) private readonly manifests: ReadonlyArray<ComponentManifestDTO>,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List flows for an organization',
    description:
      'Returns a paginated list of flows within the org. Server-side cap is 200 per page. ' + 'Pass the returned `nextCursor` as the `cursor` query param to advance to the next page. ' + 'Org-scoped via the orgId path param. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max items to return (capped at 200).' })
  @ApiQuery({ name: 'cursor', required: false, type: String, description: 'Opaque pagination cursor from a previous response.' })
  @ApiOkResponse({ description: 'Paginated flow list. Shape: { items: FlowRowDTO[], nextCursor: string | null }.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string, @Query('limit') rawLimit?: string, @Query('cursor') cursor?: string): Promise<{ items: FlowRowDTO[]; nextCursor: string | null }> {
    const limit = rawLimit !== undefined ? parseInt(rawLimit, 10) : undefined;
    return this.flowService.listForOrg(organizationId, limit, cursor);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a flow',
    description: 'Creates a new flow inside the organization with an empty graph by default. Emits flow.created. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiCreatedResponse({ type: FlowWithTriggerSecretsDTO, description: 'The newly-created flow, with the one-time `triggerSecrets` of the webhook triggers in its graph.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async create(@Param('orgId', ParseUUIDPipe) organizationId: string, @Body() body: CreateFlowDTO, @CurrentUser() user: RequestUser) {
    return this.flowService.create(organizationId, body, user.sub);
  }

  @Get(':flowId')
  @ApiOperation({
    summary: 'Get a flow by id',
    description: 'Fetches a single flow scoped to the organization. Requires FLOW_READ. Without FLOW_EDIT the credentials written into the graph are shown as `[REDACTED]`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: Flow, description: 'The requested flow.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getOne(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Req() req: ActingRequest) {
    const flow: Flow & { data?: FlowGraph } = await this.flowService.findOne(organizationId, flowId);
    // The answer has the graph up to three times: `data` is that of the draft, or else of the published version.
    for (const part of [flow, flow.draftVersion, flow.publishedVersion]) if (part?.data) part.data = graphForReader(part.data, req, organizationId, this.manifests);
    return flow;
  }

  @Get(':flowId/interface')
  @ApiOperation({
    summary: 'Get a flow typed I/O interface',
    description: "Returns the typed input/output signature for the flow's active version (published, falling back to draft). Returns 404 if the flow is not found, 422 if the version has no typed interface. Requires FLOW_READ.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ description: 'The typed I/O interface for the active version.' })
  @ApiNotFoundResponse({ description: 'Flow or version not found in this organization.' })
  @ApiUnprocessableEntityResponse({ description: 'Flow has no typed interface (FLOW_NOT_CALLABLE).' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getInterface(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<FlowInterfaceDTO> {
    return this.flowService.getVersionInterface(organizationId, flowId);
  }

  @Patch(':flowId')
  @ApiOperation({
    summary: 'Update a flow',
    description:
      'Patches the flow header (name/description/icon/gradient/isActive) and/or the working graph. Emits flow.updated. When a graph patch introduces new webhook trigger vertices, the response includes a one-time `triggerSecrets` map keyed by vertexId — capture immediately, never returned again. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: FlowWithTriggerSecretsDTO, description: 'The updated flow. `triggerSecrets` is omitted when no new webhook trigger vertices were introduced by this save.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @ApiConflictResponse({
    description:
      'Two distinct conflicts, discriminated by the `code` field. `FLOW_LOCKED` — another user holds the advisory edit lock; body carries `lockedByUserId`/`lockedAt`. ' +
      '`FLOW_VERSION_STALE` — the `expectedVersionId` sent with a graph patch no longer matches the server, i.e. someone else saved in between; body is FlowVersionConflictDTO, whose `currentVersionId` is both the version to display and the token to re-send in order to overwrite. Only raised when `data` is present and a token was supplied.',
    type: FlowVersionConflictDTO,
  })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async patch(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: UpdateFlowDTO, @CurrentUser() user: RequestUser): Promise<FlowWithTriggerSecretsDTO> {
    const { flow, triggerSecrets } = await this.flowService.update(organizationId, flowId, body, user.sub);
    return withTriggerSecrets(flow, triggerSecrets);
  }

  @Delete(':flowId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Soft-delete a flow',
    description:
      'Marks the flow as deleted. The flow disappears from the flows list and triggers stop firing, but FlowRun history remains accessible via the Logs page. Emits flow.deleted. Returns 404 if the flow is already deleted. Requires FLOW_DELETE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiNoContentResponse({ description: 'Flow soft-deleted.' })
  @ApiNotFoundResponse({ description: 'Flow not found or already deleted.' })
  @RequirePermissions(PermissionENUM.FLOW_DELETE)
  async delete(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.flowService.deleteFlow(organizationId, flowId, user.sub);
  }

  @Post(':flowId/disable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Disable a flow',
    description: 'Marks the flow inactive so triggers do not fire. Emits flow.disabled. Idempotent. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: Flow, description: 'The flow with isActive=false.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async disable(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.flowService.disable(organizationId, flowId, user.sub);
  }

  @Post(':flowId/enable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Enable a flow',
    description: 'Marks the flow active so triggers may fire. Emits flow.enabled. Idempotent. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: Flow, description: 'The flow with isActive=true.' })
  @ApiNotFoundResponse({ description: 'Flow not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async enable(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.flowService.enable(organizationId, flowId, user.sub);
  }

  @Post(':flowId/duplicate')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Duplicate a flow',
    description:
      'Creates a copy of the flow with an auto-incremented name (e.g. "My Flow (1)"). ' +
      'The graph and presentation metadata are copied; the copy starts enabled but UNPUBLISHED ' +
      '(publishedVersionId null) so copied schedule/webhook triggers cannot fire until it is published. ' +
      'Outbound webhook config is not copied. Emits flow.created. Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Source flow id' })
  @ApiCreatedResponse({ type: FlowWithTriggerSecretsDTO, description: 'The newly-created copy, with the one-time `triggerSecrets` of its webhook triggers.' })
  @ApiNotFoundResponse({ description: 'Source flow not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async duplicate(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser) {
    return this.flowService.duplicate(organizationId, flowId, user.sub);
  }
}
