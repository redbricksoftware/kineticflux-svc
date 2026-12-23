import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiConflictResponse, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CreateSecretRefDTO, DependentFlowDTO, NodeTypeENUM, PermissionENUM, SecretKindENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { DependencyGraphService } from '../../dependency-graph/services/dependencyGraph.service.js';
import { SetAllowedOnAgentsDTO } from '../dtos/setAllowedOnAgents.dto.js';
import { SetSecretValueDTO } from '../dtos/setSecretValue.dto.js';
import { isReservedName } from '../secretRefNames.js';
import { type SecretCaller, SecretRefService } from '../services/secretRef.service.js';

@ApiTags('SecretRefs')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks the required permission for this organization.' })
@Controller('organizations/:orgId/secret-refs')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class SecretRefController {
  constructor(
    private readonly service: SecretRefService,
    private readonly dependencyGraph: DependencyGraphService,
  ) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'List secret refs for an organization',
    description: 'Returns active SecretRefs scoped to :orgId, optionally filtered by kind. The plaintext value is never returned — only the metadata (id, name, kind, vault path, isActive). Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiQuery({
    name: 'kind',
    required: false,
    enum: SecretKindENUM,
    enumName: 'SecretKindENUM',
    description: 'Filter to a single secret kind.',
  })
  @ApiOkResponse({
    description: 'Active secret refs for the organization (metadata only — no plaintext values).',
    schema: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          secretRefId: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          kind: { type: 'string', enum: Object.values(SecretKindENUM) },
          vaultPath: { type: 'string' },
          isActive: { type: 'boolean' },
          bindable: { type: 'boolean', description: 'Whether a flow may use it. False for those that belong to a connection, Assist or billing: saving a flow with one is refused.' },
          allowedOnAgents: { type: 'boolean', description: 'Whether flows that run on an on-prem agent may use it.' },
          createdAt: { type: 'string', format: 'date-time', nullable: true },
        },
        required: ['secretRefId', 'name', 'kind', 'vaultPath', 'isActive', 'bindable', 'allowedOnAgents'],
      },
    },
  })
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string, @Query('kind') kind?: SecretKindENUM) {
    const rows = await this.service.list(organizationId, kind);
    const notBindable = await this.service.notBindable(
      organizationId,
      rows.map((r) => r.secretRefId),
    );
    return rows.map((r) => ({
      secretRefId: r.secretRefId,
      name: r.name,
      kind: r.kind,
      vaultPath: r.vaultPath,
      isActive: r.isActive,
      bindable: !notBindable.has(r.secretRefId),
      allowedOnAgents: r.allowedOnAgents === true && !notBindable.has(r.secretRefId),
      createdAt: r.standardFields?.createdDate ?? null,
    }));
  }

  @Post()
  @RequirePermissions(PermissionENUM.SECRET_MANAGE)
  @ApiOperation({
    summary: 'Create a secret ref',
    description:
      'Writes the plaintext value to Vault and stores a metadata row pointing at the resulting path. The plaintext is NEVER returned — the response includes only id/name/kind/vaultPath/isActive. organizationId is sourced exclusively from :orgId. Audit-logged via SecretAccessLog. Requires SECRET_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiCreatedResponse({
    description: 'Newly created secret ref (metadata only — plaintext is not returned).',
    schema: {
      type: 'object',
      properties: {
        secretRefId: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        kind: { type: 'string', enum: Object.values(SecretKindENUM) },
        vaultPath: { type: 'string' },
        isActive: { type: 'boolean' },
        allowedOnAgents: { type: 'boolean' },
        createdAt: { type: 'string', format: 'date-time', nullable: true },
      },
      required: ['secretRefId', 'name', 'kind', 'vaultPath', 'isActive', 'allowedOnAgents'],
    },
  })
  @ApiBadRequestResponse({ description: 'Validation failure (missing field, value too long, etc.), or a name that only svc gives (SECRET_NAME_RESERVED).' })
  @ApiConflictResponse({ description: 'A secret ref with the same name already exists in this organization.' })
  async create(@Param('orgId', ParseUUIDPipe) organizationId: string, @Body() body: CreateSecretRefDTO, @Req() req: Request) {
    // The name says that svc made it, and what for (svc-944-02).
    if (isReservedName(body.name)) throw new BadRequestException({ code: 'SECRET_NAME_RESERVED', message: 'Names that begin like this are for the secrets that svc makes itself' });
    const userId = (req.user as { sub: string })?.sub ?? 'unknown';
    const created = await this.service.create(organizationId, { name: body.name, kind: body.kind, value: body.value, allowedOnAgents: body.allowedOnAgents }, userId, req.ip);
    return {
      secretRefId: created.secretRefId,
      name: created.name,
      kind: created.kind,
      vaultPath: created.vaultPath,
      isActive: created.isActive,
      allowedOnAgents: created.allowedOnAgents === true,
      createdAt: created.standardFields?.createdDate ?? null,
    };
  }

  @Put(':secretRefId/value')
  @RequirePermissions(PermissionENUM.SECRET_MANAGE)
  @ApiOperation({
    summary: 'Give a secret ref a new value',
    description:
      'Stores a new value under the same id and name, so everything that uses the secret goes on with it. Works without the old value: this repairs the secrets ' +
      'that /vault/rotate and /vault/recover name in a 422 SECRET_UNREADABLE, also deleted ones that a flow still uses. The value is NEVER returned. Requires SECRET_MANAGE, and the right to manage what uses the secret: CONNECTOR_MANAGE for a connector instance, FLOW_EDIT for the webhooks of a flow, ASSIST_ORG_CONFIGURE for the Assist of the organization. The Assist key of a person can only be set by that person, a secret of billing only by platform staff.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'secretRefId', type: String, format: 'uuid', description: 'Secret ref id.' })
  @ApiOkResponse({ description: 'The secret ref (metadata only).' })
  @ApiBadRequestResponse({ description: 'Validation failure (missing value, value too long, etc.).' })
  @ApiNotFoundResponse({ description: 'Secret ref not found in this organization.' })
  @ApiConflictResponse({ description: 'The vault is locked or stranded, or the secret has got another value at the same moment (SECRET_VALUE_SUPERSEDED).' })
  async setValue(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('secretRefId', ParseUUIDPipe) secretRefId: string, @Body() body: SetSecretValueDTO, @CurrentUser() user: RequestUser, @Req() req: Request) {
    const saved = await this.service.setValue(organizationId, secretRefId, body.value, this.caller(user, organizationId, req));
    return { secretRefId: saved.secretRefId, name: saved.name, kind: saved.kind, isActive: saved.isActive };
  }

  @Put(':secretRefId/allowed-on-agents')
  @RequirePermissions(PermissionENUM.SECRET_MANAGE)
  @ApiOperation({
    summary: 'Allow or forbid a secret on on-prem agents',
    description: 'Off by default. Also takes effect for runs that have not got their secrets yet. Requires SECRET_MANAGE. Refused for the secrets that svc made for a connection, Assist or billing (SECRET_RESERVED).',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'secretRefId', type: String, format: 'uuid', description: 'Secret ref id.' })
  @ApiOkResponse({ description: 'The secret ref (metadata only).' })
  @ApiNotFoundResponse({ description: 'No active secret ref with this id in this organization.' })
  async setAllowedOnAgents(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('secretRefId', ParseUUIDPipe) secretRefId: string, @Body() body: SetAllowedOnAgentsDTO, @CurrentUser() user: RequestUser) {
    const saved = await this.service.setAllowedOnAgents(organizationId, secretRefId, body.allowedOnAgents, user.sub);
    return { secretRefId: saved.secretRefId, name: saved.name, kind: saved.kind, isActive: saved.isActive, allowedOnAgents: saved.allowedOnAgents === true };
  }

  /** For the rights that depend on the secret, so that no guard can check them. */
  private caller(user: RequestUser, organizationId: string, req: Request): SecretCaller {
    return { userId: user.sub, may: (permission, everywhere) => this.may(user, everywhere ? null : organizationId, permission), ipAddress: req.ip };
  }

  private may(user: RequestUser, organizationId: string | null, permission: PermissionENUM): boolean {
    return user.userPermissions?.some((entry) => (entry.organizationId === null || entry.organizationId === organizationId) && entry.permissions.includes(permission)) ?? false;
  }

  @Delete(':secretRefId')
  @RequirePermissions(PermissionENUM.SECRET_MANAGE)
  @ApiOperation({
    summary: 'Soft-delete a secret ref',
    description:
      'Marks the SecretRef inactive. If no flow bindings reference it, the row and Vault path are hard-deleted. ' +
      'If dependent flows exist (via the org dependency graph), returns 409 DEPENDENT_FLOWS_EXIST with vertex-level detail. ' +
      'Pass ?force=true with ORG_DEPENDENCY_GRAPH_ADMIN permission to bypass the graph guard. ' +
      'Audit-logged via SecretAccessLog. Requires SECRET_MANAGE, and the right to manage what uses the secret, as for a new value; the Assist key of another person can be deleted with ASSIST_ORG_CONFIGURE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'secretRefId', type: String, format: 'uuid', description: 'Secret ref id to delete.' })
  @ApiQuery({ name: 'force', required: false, type: String, description: 'Pass "true" with ORG_DEPENDENCY_GRAPH_ADMIN to bypass the dependency guard.' })
  @ApiOkResponse({
    description: 'Soft-delete result. hardDeleted = true when the row + Vault path were also removed.',
    schema: {
      type: 'object',
      properties: {
        hardDeleted: { type: 'boolean' },
      },
      required: ['hardDeleted'],
    },
  })
  @ApiNotFoundResponse({ description: 'Secret ref not found in this organization.' })
  @ApiConflictResponse({ description: 'Secret ref is still referenced by one or more flows (DEPENDENT_FLOWS_EXIST), or in use by a connection, trigger, webhook, Assist or billing (SECRET_IN_USE).' })
  async remove(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('secretRefId', ParseUUIDPipe) secretRefId: string, @Query('force') force: string | undefined, @CurrentUser() user: RequestUser, @Req() req: Request) {
    const caller = this.caller(user, organizationId, req);
    await this.service.assertMayChange(organizationId, secretRefId, caller, 'delete');
    const inbound = await this.dependencyGraph.findInboundEdgesFresh({
      organizationId,
      targetType: NodeTypeENUM.SECRET_REF,
      targetId: secretRefId,
      refreshIfOlderThanMs: 5 * 60 * 1000,
    });

    if (inbound.length > 0) {
      const canForce = force === 'true' && this.may(user, organizationId, PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN);
      if (!canForce) {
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
    }

    return this.service.softDelete(organizationId, secretRefId, user.sub, req.ip, caller);
  }

  @Get(':secretRefId/dependents')
  @RequirePermissions(PermissionENUM.SECRET_MANAGE)
  @ApiOperation({ summary: 'List flows that depend on this secret ref (vertex-level)' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'secretRefId', type: String, format: 'uuid', description: 'Secret ref id.' })
  @ApiOkResponse({ type: [DependentFlowDTO], description: 'Flows that reference this secret ref, with vertex-level detail.' })
  async dependents(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('secretRefId', ParseUUIDPipe) secretRefId: string): Promise<DependentFlowDTO[]> {
    const edges = await this.dependencyGraph.findInboundEdgesFresh({
      organizationId: orgId,
      targetType: NodeTypeENUM.SECRET_REF,
      targetId: secretRefId,
      refreshIfOlderThanMs: 5 * 60 * 1000,
    });
    return edges.map((e) => ({
      flowId: e.sourceId,
      vertexId: e.sourceLocation.vertexId,
      componentName: e.sourceLocation.componentName,
      inputName: e.sourceLocation.inputName,
    }));
  }
}
