// svc/src/mcp-servers/controllers/mcpServerClients.controller.ts
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
// Value (not type-only) import — @Body() relies on emitDecoratorMetadata's
// design:paramtypes to hand the real class to Nest's global ValidationPipe;
// `import type` would elide the import and break automatic DTO validation.
import { CreateMcpClientDTO } from '@kineticflux/shared-dto/mcp-server/dto/createMcpClient.dto';
import { McpClientResponseDTO, McpClientSecretRevealDTO } from '@kineticflux/shared-dto/mcp-server/dto/mcpServerResponse.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { McpServerManagementService } from '../services/mcpServerManagement.service.js';

/**
 * M2M OAuth client mint/list/revoke surface for a virtual MCP server
 * (program D, spec §8, task 10) — sibling to `McpServerManagementController`
 * (task 9), split into its own controller/route file so the `/clients`
 * sub-collection stays isolated. Delegates entirely to
 * `McpServerManagementService.mintClient/listClients/revokeClient`, which
 * wrap program C's `OAuthClientService` (mint/disable a CONFIDENTIAL
 * client_credentials client) with org+server-scoped ownership checks.
 *
 * Same guard stack as the sibling management controller:
 * `AccessTokenGuard` + `PermissionsRESTGuard` via `@RequirePermissions` —
 * this is the ADMIN UI's backend, reached with a normal svc access-token
 * cookie, NOT the MCP-OAuth guard that gates the runtime transport.
 *
 * `:clientId` deliberately has NO `ParseUUIDPipe` — `OAuthClient.clientId`
 * is a human-legible `client_<32hex>` string (see the entity doc), not a
 * uuid.
 */
@ApiTags('MCP Servers')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks the required permission for this organization.' })
@Controller('organizations/:orgId/mcp-servers/:id/clients')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class McpServerClientsController {
  constructor(private readonly management: McpServerManagementService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({
    summary: 'Mint a confidential OAuth client (client_credentials) for M2M access to this MCP server',
    description: 'The plaintext secret is returned in THIS response ONLY — it is never retrievable again afterward. Emits mcp_server.client.created. Requires MCP_SERVER_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiCreatedResponse({ type: McpClientSecretRevealDTO })
  @ApiNotFoundResponse({ description: 'MCP server not found in this organization.' })
  async mint(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string, @Body() body: CreateMcpClientDTO, @CurrentUser() user: RequestUser): Promise<McpClientSecretRevealDTO> {
    return this.management.mintClient(organizationId, mcpServerId, body, user.sub);
  }

  @Get()
  @RequirePermissions(PermissionENUM.MCP_SERVER_READ)
  @ApiOperation({
    summary: 'List OAuth clients bound to this MCP server',
    description: 'Metadata only — never includes secret material. Requires MCP_SERVER_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [McpClientResponseDTO] })
  @ApiNotFoundResponse({ description: 'MCP server not found in this organization.' })
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string): Promise<McpClientResponseDTO[]> {
    return this.management.listClients(organizationId, mcpServerId);
  }

  @Delete(':clientId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PermissionENUM.MCP_SERVER_MANAGE)
  @ApiOperation({
    summary: 'Revoke (disable) an OAuth client bound to this MCP server',
    description:
      'Idempotent at the OAuthClientService layer. A clientId that does not belong to THIS server/org 404s the same way an unknown clientId would — it never reveals whether the id exists elsewhere. Emits mcp_server.client.revoked. Requires MCP_SERVER_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'clientId', type: String, description: 'Format client_<32hex> — not a uuid.' })
  @ApiNoContentResponse({ description: 'OAuth client revoked.' })
  @ApiNotFoundResponse({ description: 'MCP server not found, or the client is not bound to this server in this organization.' })
  async revoke(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) mcpServerId: string, @Param('clientId') clientId: string, @CurrentUser() user: RequestUser): Promise<void> {
    await this.management.revokeClient(organizationId, mcpServerId, clientId, user.sub);
  }
}
