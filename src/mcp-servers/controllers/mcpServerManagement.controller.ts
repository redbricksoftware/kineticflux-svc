// svc/src/mcp-servers/controllers/mcpServerManagement.controller.ts
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common';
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
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
// Value (not type-only) imports — @Body() relies on emitDecoratorMetadata's
// design:paramtypes to hand the real class to Nest's global ValidationPipe;
// `import type` would elide the import and break automatic DTO validation.
import { CreateMcpServerDTO } from '@kineticflux/shared-dto/mcp-server/dto/createMcpServer.dto';
import { UpdateMcpServerDTO } from '@kineticflux/shared-dto/mcp-server/dto/updateMcpServer.dto';
import { UpsertMcpServerFlowDTO } from '@kineticflux/shared-dto/mcp-server/dto/upsertMcpServerFlow.dto';
import { EligibleFlowDTO, McpServerFlowAssignmentDTO, McpServerResponseDTO } from '@kineticflux/shared-dto/mcp-server/dto/mcpServerResponse.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { McpServerManagementService } from '../services/mcpServerManagement.service.js';

/**
 * Management REST surface for virtual MCP servers (program D, spec §8/§15,
 * task 9) — CRUD + flow assignment + eligible-flows. Standard REST-only Nest
 * stack: `AccessTokenGuard` + `PermissionsRESTGuard` via `@RequirePermissions`
 * (same shape as `ConnectorInstanceController`), NOT the MCP-OAuth guard that
 * gates the runtime transport at `/organizations/:orgId/mcp/:slug`
 * (`McpServerRuntimeController`, task 8) — this controller is the ADMIN UI's
 * backend, reached with a normal svc access-token cookie.
 */
@ApiTags('MCP Servers')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks the required permission for this organization.' })
@Controller('organizations/:orgId/mcp-servers')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class McpServerManagementController {
  constructor(private readonly management: McpServerManagementService) {}

  @Get()
  @RequirePermissions(PermissionENUM.MCP_SERVER_READ)
  @ApiOperation({ summary: 'List virtual MCP servers for an organization', description: 'Org-scoped. Requires MCP_SERVER_READ.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [McpServerResponseDTO] })
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string): Promise<McpServerResponseDTO[]> {
    return this.management.list(organizationId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({
    summary: 'Create a virtual MCP server',
    description: 'Slug is server-suggested from `name` when omitted. Emits mcp_server.created. Requires MCP_SERVER_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiCreatedResponse({ type: McpServerResponseDTO })
  @ApiBadRequestResponse({ description: 'Missing/blank name, or an explicitly-supplied slug is reserved.' })
  @ApiConflictResponse({ description: 'An explicitly-supplied slug is already in use in this organization.' })
  async create(@Param('orgId', ParseUUIDPipe) organizationId: string, @Body() body: CreateMcpServerDTO, @CurrentUser() user: RequestUser): Promise<McpServerResponseDTO> {
    return this.management.create(organizationId, body, user.sub);
  }

  @Get(':id')
  @RequirePermissions(PermissionENUM.MCP_SERVER_READ)
  @ApiOperation({
    summary: 'Fetch a virtual MCP server, including its live toolset preview',
    description: 'Includes `tools`, derived via McpServerToolsetService.resolveToolset — exactly what MCP clients see. Requires MCP_SERVER_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: McpServerResponseDTO })
  @ApiNotFoundResponse({ description: 'MCP server not found in this organization.' })
  async findOne(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string) {
    return this.management.findDetail(organizationId, mcpServerId);
  }

  @Patch(':id')
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({
    summary: 'Update a virtual MCP server',
    description: 'A slug change requires confirmBreakingSlugChange: true (renaming breaks the canonical URL bound into existing OAuth tokens). Emits mcp_server.updated. Requires MCP_SERVER_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: McpServerResponseDTO })
  @ApiBadRequestResponse({ description: 'Blank name, reserved slug, or a slug change without confirmBreakingSlugChange.' })
  @ApiConflictResponse({ description: 'The new slug is already in use in this organization.' })
  @ApiNotFoundResponse({ description: 'MCP server not found in this organization.' })
  async update(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string, @Body() body: UpdateMcpServerDTO, @CurrentUser() user: RequestUser): Promise<McpServerResponseDTO> {
    return this.management.update(organizationId, mcpServerId, body, user.sub);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({
    summary: 'Delete a virtual MCP server',
    description:
      'Bound OAuth clients are disabled (audit-logged) before the row is removed; ON DELETE CASCADE then removes flow assignments, bound clients, consent grants, and outstanding OAuth artifacts for this server. Emits mcp_server.deleted. Requires MCP_SERVER_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'MCP server deleted.' })
  @ApiNotFoundResponse({ description: 'MCP server not found in this organization.' })
  async remove(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.management.delete(organizationId, mcpServerId, user.sub);
  }

  @Get(':id/eligible-flows')
  @RequirePermissions(PermissionENUM.MCP_SERVER_READ)
  @ApiOperation({
    summary: 'List every org flow annotated with MCP-exposure eligibility',
    description: "reason is one of NOT_PUBLISHED | NOT_CALLABLE when eligible=false (no PRIVATE-visibility variant). Includes each flow's current assignment on this server, if any. Requires MCP_SERVER_READ.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [EligibleFlowDTO] })
  @ApiNotFoundResponse({ description: 'MCP server not found in this organization.' })
  async eligibleFlows(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string): Promise<EligibleFlowDTO[]> {
    return this.management.eligibleFlows(organizationId, mcpServerId);
  }

  @Put(':id/flows/:flowId')
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({
    summary: 'Attach/update a flow assignment on a virtual MCP server',
    description:
      'Full-replace upsert: omitted optional fields reset to their default (toolName/toolDescription -> null, enabled -> true) on every call. kind: INCLUDE requires the flow be published + callable (422 NOT_PUBLISHED / NOT_CALLABLE otherwise); EXCLUDE never requires eligibility. Emits mcp_server.flow.assigned. Requires MCP_SERVER_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: McpServerFlowAssignmentDTO })
  @ApiNotFoundResponse({ description: 'MCP server or flow not found in this organization.' })
  @ApiUnprocessableEntityResponse({ description: 'kind: INCLUDE on a flow that is not published or not callable.' })
  @ApiConflictResponse({ description: 'toolName is already used by another flow on this server.' })
  async assignFlow(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('id', ParseUUIDPipe) mcpServerId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: UpsertMcpServerFlowDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<McpServerFlowAssignmentDTO> {
    return this.management.assignFlow(organizationId, mcpServerId, flowId, body, user.sub);
  }

  @Delete(':id/flows/:flowId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({ summary: 'Detach a flow assignment from a virtual MCP server', description: 'Emits mcp_server.flow.removed. Requires MCP_SERVER_MANAGE.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid' })
  @ApiNoContentResponse({ description: 'Flow assignment removed.' })
  @ApiNotFoundResponse({ description: 'MCP server or flow assignment not found.' })
  async removeFlow(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.management.removeFlow(organizationId, mcpServerId, flowId, user.sub);
  }
}
