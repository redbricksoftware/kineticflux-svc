import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, HttpStatus, Logger, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { CredentialTestResponseDTO } from '@kineticflux/shared-dto';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiMethodNotAllowedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ConnectorInstance, ConnectorInstanceUsageDTO, CreateConnectorInstanceDTO, DependentFlowDTO, NodeTypeENUM, PermissionENUM, PreviewConnectorTestDTO, PreviewConnectorTestResultDTO, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { actingUserOf, evaluateUserPermissions, type ActingRequest } from '../../auth/services/permission-evaluator.js';
import { DependencyGraphService } from '../../dependency-graph/services/dependencyGraph.service.js';
import { type ConnectionCaller, ConnectorInstanceService } from '../services/connectorInstance.service.js';

// Per-IP throttle for the preview-test probe. Caps interactive SSRF surface
// exposed by SFTP/S3 host fields. 5 req/min/IP is generous for legitimate
// "edit connection → click Test" flows; tighter than the global 300/min
// default. Closes open question #4 from
// docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md.
const PREVIEW_TEST_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

/**
 * The 8-4-4-4-12 hex shape Postgres accepts for its `uuid` type.
 *
 * Deliberately NOT the stricter RFC-4122 form (which pins the version and
 * variant nibbles): Postgres does not check those, so ids that are perfectly
 * valid `uuid` column values would be rejected here as malformed. The only job
 * of this gate is to keep a value that Postgres CANNOT parse (22P02 → 500) out
 * of the query.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function callerOf(request: ActingRequest, organizationId: string): ConnectionCaller {
  const user = actingUserOf(request);
  return { managesSecrets: user !== undefined && evaluateUserPermissions(user, organizationId, { requireAll: [PermissionENUM.SECRET_MANAGE] }) };
}

@ApiTags('Connectors — Instances')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks the required permission for this organization.' })
@Controller('organizations/:orgId/connectors')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ConnectorInstanceController {
  private readonly logger = new Logger(ConnectorInstanceController.name);

  constructor(
    private readonly instanceService: ConnectorInstanceService,
    private readonly dependencyGraph: DependencyGraphService,
  ) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'List connector instances for an organization',
    description: 'Returns every ConnectorInstance owned by the org (including soft-disabled ones). Org-scoped: requires FLOW_READ on :orgId.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ type: [ConnectorInstance], description: 'Connector instances for the organization.' })
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string) {
    const rows = await this.instanceService.listForOrg(organizationId);
    return rows.map(toRowDTO);
  }

  @Get('instances/usage')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Connector instance usage — which flows reference each instance',
    description:
      'Returns usage data for connector instances in :orgId. ' +
      'When ?ids= is omitted, returns usage for ALL instances in the org. ' +
      'When ?ids=uuid1,uuid2,... is provided, returns only those instances. ' +
      'Scans both publishedVersionId and draftVersionId of every flow in the org. ' +
      'Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiQuery({
    name: 'ids',
    required: false,
    type: String,
    description: 'Comma-separated connector instance UUIDs to filter. Omit for all-of-org.',
  })
  @ApiOkResponse({ type: [ConnectorInstanceUsageDTO], description: 'Usage data per connector instance.' })
  @ApiBadRequestResponse({ description: 'One or more values in ?ids= is not a UUID.' })
  async listUsage(@Param('orgId', ParseUUIDPipe) organizationId: string, @Query('ids') idsParam?: string): Promise<ConnectorInstanceUsageDTO[]> {
    const ids = idsParam
      ? idsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    // The ids land in an `In(...)` predicate and a `$2::uuid[]` cast against a
    // uuid column, so a non-UUID value fails inside Postgres as 22P02
    // (invalid_text_representation) and surfaces as a 500. Validate here — a
    // malformed query string is a client error, not a server fault. `ids`
    // filtering to empty is meaningful and passes through: the service reads it
    // as "these zero instances", not "all of them".
    const malformed = ids?.filter((id) => !UUID_PATTERN.test(id)) ?? [];
    if (malformed.length > 0) {
      throw new BadRequestException(`ids must be a comma-separated list of UUIDs; invalid: ${malformed.join(', ')}`);
    }
    return this.instanceService.listUsage(organizationId, ids);
  }

  @Get(':id')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({
    summary: 'Fetch a single connector instance',
    description: 'Returns one ConnectorInstance scoped to :orgId. 404 when the instance does not exist within the org. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'Connector instance id.' })
  @ApiOkResponse({ type: ConnectorInstance, description: 'The requested connector instance.' })
  @ApiNotFoundResponse({ description: 'Connector instance not found in this organization.' })
  async findOne(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) connectorInstanceId: string) {
    const row = await this.instanceService.findById(organizationId, connectorInstanceId);
    return toRowDTO(row);
  }

  @Get(':id/dependents')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'List flows that depend on this connector instance (vertex-level)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'Connector instance id.' })
  @ApiOkResponse({ type: [DependentFlowDTO], description: 'Flows that reference this connector instance, with vertex-level detail.' })
  async dependents(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('id', ParseUUIDPipe) id: string): Promise<DependentFlowDTO[]> {
    const edges = await this.dependencyGraph.findInboundEdgesFresh({
      organizationId: orgId,
      targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
      targetId: id,
      refreshIfOlderThanMs: 5 * 60 * 1000,
    });
    return edges.map((e) => ({
      flowId: e.sourceId,
      vertexId: e.sourceLocation.vertexId,
      componentName: e.sourceLocation.componentName,
      inputName: e.sourceLocation.inputName,
    }));
  }

  @Post('instances/preview-test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(PREVIEW_TEST_THROTTLE)
  @ApiOperation({
    summary: 'Probe a connector configuration without persisting',
    description:
      'Materializes a transient vendor client from the form body and runs a non-mutating ' +
      'probe (S3: HeadBucket; SFTP: structural validation only in Phase 1). Returns ' +
      '{ok: true} on success, {ok: false, message} on failure. No persistence; no ' +
      'SecretRef written. Requires CONNECTOR_MANAGE. Rate-limited to 5 req/min/IP to ' +
      'cap interactive SSRF surface against the SFTP/S3 host fields.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ type: PreviewConnectorTestResultDTO, description: 'Probe result.' })
  @ApiBadRequestResponse({ description: 'Credential shape validation failure (e.g. invalid bucket name).' })
  @ApiNotFoundResponse({ description: 'Referenced connectorId does not exist.' })
  async previewTest(@Param('orgId', ParseUUIDPipe) organizationId: string, @Body() body: PreviewConnectorTestDTO): Promise<PreviewConnectorTestResultDTO> {
    return this.instanceService.previewTest(organizationId, body);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Create a connector instance',
    description:
      'Creates a ConnectorInstance under :orgId pointing at a catalog Connector and (when authType !== NONE) a SecretRef. Emits connectorInstance.created. Requires CONNECTOR_MANAGE, and with secretRefId also SECRET_MANAGE (403 SECRET_MANAGE_REQUIRED).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiCreatedResponse({ type: ConnectorInstance, description: 'The newly created connector instance.' })
  @ApiBadRequestResponse({ description: 'Validation failure (missing required field, bad UUID, etc.).' })
  @ApiNotFoundResponse({ description: 'Referenced connectorId or secretRefId does not exist in this organization.' })
  @ApiConflictResponse({ description: 'An instance with the same name already exists in this organization.' })
  async create(@Param('orgId', ParseUUIDPipe) organizationId: string, @Body() body: CreateConnectorInstanceDTO, @CurrentUser() user: RequestUser, @Req() request: ActingRequest) {
    const created = await this.instanceService.create(organizationId, body, user.sub, callerOf(request, organizationId));
    const row = await this.instanceService.findJustWritten(organizationId, created.connectorInstanceId);
    return toRowDTO(row);
  }

  @Patch(':id')
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Update a connector instance',
    description: 'Partial update of a ConnectorInstance scoped to :orgId. Emits connectorInstance.updated. Requires CONNECTOR_MANAGE, and with another secretRefId also SECRET_MANAGE (403 SECRET_MANAGE_REQUIRED).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'Connector instance id.' })
  @ApiOkResponse({ type: ConnectorInstance, description: 'The updated connector instance.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the update payload.' })
  @ApiNotFoundResponse({ description: 'Connector instance or referenced secretRefId not found in this organization.' })
  @ApiConflictResponse({ description: 'Renaming would collide with an existing instance name in this organization.' })
  async update(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) connectorInstanceId: string, @Body() body: UpdateConnectorInstanceDTO, @CurrentUser() user: RequestUser, @Req() request: ActingRequest) {
    await this.instanceService.update(organizationId, connectorInstanceId, body, user.sub, callerOf(request, organizationId));
    const row = await this.instanceService.findJustWritten(organizationId, connectorInstanceId);
    return toRowDTO(row);
  }

  @Patch(':vendor/instances/:instanceId')
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Update a connector instance (vendor-scoped path)',
    description:
      'Partial update of a ConnectorInstance addressed by (vendor, instanceId). Functionally identical to ' +
      'PATCH /organizations/:orgId/connectors/:id; the vendor path segment lets the canvas auth modal ' +
      'construct the URL from its current selection without a second lookup. Emits connectorInstance.updated. ' +
      'Requires CONNECTOR_MANAGE, and with another secretRefId also SECRET_MANAGE (403 SECRET_MANAGE_REQUIRED).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'vendor', type: String, description: 'Connector vendor slug. Informational; the service identifies the instance by id alone.' })
  @ApiParam({ name: 'instanceId', type: String, format: 'uuid', description: 'Connector instance id.' })
  @ApiOkResponse({ type: ConnectorInstance, description: 'The updated connector instance.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the update payload.' })
  @ApiNotFoundResponse({ description: 'Connector instance not found in this organization.' })
  @ApiConflictResponse({ description: 'Renaming would collide with an existing instance name in this organization.' })
  async patchByVendor(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('vendor') _vendor: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() body: UpdateConnectorInstanceDTO,
    @CurrentUser() user: RequestUser,
    @Req() request: ActingRequest,
  ) {
    await this.instanceService.update(organizationId, instanceId, body, user.sub, callerOf(request, organizationId));
    const row = await this.instanceService.findJustWritten(organizationId, instanceId);
    return toRowDTO(row);
  }

  @Post(':vendor/instances/:instanceId/credential-test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @ApiOperation({
    summary: "Test an existing connector instance's credentials (vault-merge path)",
    description:
      'Loads the stored vault for the instance, merges the caller-supplied `fields` patch on top ' +
      "(empty patch = test exactly what's stored), validates the merged shape, then calls the " +
      'runner test adapter. Returns the same {status, durationMs, reason?} shape as the create-mode ' +
      'test endpoint. No persistence, no SecretRef rotation. ' +
      'Enables the canvas Edit-modal "Test connection" button to work without the user re-typing secrets. ' +
      'Org-scoped: 404 when the instance does not belong to :orgId. ' +
      'Rate-limited to 5 req/min per (user, vendor). Requires CONNECTOR_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'vendor', type: String, description: 'Connector vendor slug. Used for routing only; the instance is identified by instanceId.' })
  @ApiParam({ name: 'instanceId', type: String, format: 'uuid', description: 'Connector instance id.' })
  @ApiOkResponse({ description: 'Test result (same shape as the vendor-level credential-test endpoint).' })
  @ApiBadRequestResponse({ description: 'Merged credential shape fails schema validation.' })
  @ApiNotFoundResponse({ description: 'Connector instance not found in this organization.' })
  @ApiMethodNotAllowedResponse({ description: 'Vendor does not support credential testing.' })
  async testInstance(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('vendor') _vendor: string, @Param('instanceId', ParseUUIDPipe) instanceId: string, @Body() body: { fields?: Record<string, unknown> }): Promise<CredentialTestResponseDTO> {
    this.logger.debug(`testInstance org=${organizationId} instance=${instanceId}`);
    const patch = body?.fields ?? {};
    return this.instanceService.testInstance(organizationId, instanceId, patch);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @ApiOperation({
    summary: 'Delete a connector instance',
    description:
      'Hard-deletes the ConnectorInstance after verifying it is not referenced by any active flow (graph-based dependency check). ' +
      'If dependent flows exist, returns 409 DEPENDENT_FLOWS_EXIST with vertex-level detail. ' +
      'Pass ?force=true with ORG_DEPENDENCY_GRAPH_ADMIN permission to bypass the graph guard; an instance that a published flow version uses is refused all the same (409 CONNECTOR_INSTANCE_IN_USE). ' +
      'Emits connectorInstance.deleted. Requires CONNECTOR_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'Connector instance id.' })
  @ApiQuery({ name: 'force', required: false, type: String, description: 'Pass "true" with ORG_DEPENDENCY_GRAPH_ADMIN to bypass the dependency guard.' })
  @ApiNoContentResponse({ description: 'Connector instance deleted.' })
  @ApiNotFoundResponse({ description: 'Connector instance not found in this organization.' })
  @ApiConflictResponse({ description: 'Instance is still referenced by one or more flows (DEPENDENT_FLOWS_EXIST) or its usage check failed (CONNECTOR_INSTANCE_IN_USE).' })
  async delete(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) connectorInstanceId: string, @Query('force') force: string | undefined, @CurrentUser() user: RequestUser) {
    const inbound = await this.dependencyGraph.findInboundEdgesFresh({
      organizationId,
      targetType: NodeTypeENUM.CONNECTOR_INSTANCE,
      targetId: connectorInstanceId,
      refreshIfOlderThanMs: 5 * 60 * 1000,
    });

    const hasAdminPermission = user.userPermissions?.some((entry) => (entry.organizationId === null || entry.organizationId === organizationId) && entry.permissions.includes(PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN)) ?? false;
    const canForce = force === 'true' && hasAdminPermission;
    if (inbound.length > 0 && !canForce) {
      throw new ConflictException({
        code: 'DEPENDENT_FLOWS_EXIST',
        dependentFlows: inbound.map((e) => ({
          flowId: e.sourceId,
          vertexId: e.sourceLocation.vertexId,
          componentName: e.sourceLocation.componentName,
          inputName: e.sourceLocation.inputName,
        })),
      });
    }
    // The graph holds published versions only, so a draft that uses the instance is found
    // by the service. Forced, it lets drafts break, but still refuses for a published version.
    await this.instanceService.delete(organizationId, connectorInstanceId, user.sub, canForce);
  }
}

// Flattens the connector relation onto the response so the web's
// ConnectorInstanceRowDTO-shaped consumers (e.g. FlowsCanvasPage's
// `i.connectorVendor === vendor` filter) work without nested access.
function toRowDTO(instance: ConnectorInstance) {
  return {
    ...instance,
    connectorVendor: instance.connector.vendor,
    connectorDisplayName: instance.connector.displayName,
    connectorIcon: instance.connector.icon,
    connectorStatus: instance.connector.status,
    connectorAllowedAuthTypes: instance.connector.allowedAuthTypes,
  };
}
