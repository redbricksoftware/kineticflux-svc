// svc/src/agents/controllers/agentsAdmin.controller.ts
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AgentRegistrationResponseDto, AgentResponseDto, CreateAgentDto, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { AgentsService } from '../services/agents.service.js';

@ApiTags('Agents')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT.' })
@ApiForbiddenResponse({ description: 'Lacks required permission for this organization.' })
@Controller('organizations/:orgId/agents')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AgentsAdminController {
  constructor(private readonly agents: AgentsService) {}

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create an agent for the organization' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiResponse({ status: 201, type: AgentRegistrationResponseDto, description: 'Agent created with one-time registration token.' })
  @RequirePermissions(PermissionENUM.AGENT_CREATE)
  create(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() body: CreateAgentDto,
    @CurrentUser() user: RequestUser,
  ): Promise<AgentRegistrationResponseDto> {
    return this.agents.create(orgId, body, user.sub);
  }

  @Get()
  @ApiOperation({ summary: 'List agents for the organization' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ type: [AgentResponseDto], description: 'List of agents in the organization.' })
  @RequirePermissions(PermissionENUM.AGENT_READ)
  list(
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ): Promise<AgentResponseDto[]> {
    return this.agents.list(orgId);
  }

  @Get(':agentId')
  @ApiOperation({ summary: 'Get agent detail' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ type: AgentResponseDto, description: 'Agent detail.' })
  @RequirePermissions(PermissionENUM.AGENT_READ)
  findOne(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('agentId', ParseUUIDPipe) agentId: string,
  ): Promise<AgentResponseDto> {
    return this.agents.findOne(orgId, agentId);
  }

  @Post(':agentId/regenerate-registration-token')
  @ApiOperation({ summary: 'Regenerate the one-time registration token for an agent' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ type: AgentRegistrationResponseDto, description: 'New one-time registration token.' })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  regenerateRegistrationToken(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<AgentRegistrationResponseDto> {
    return this.agents.regenerateRegistrationToken(orgId, agentId, user.sub);
  }

  @Post(':agentId/revoke')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke an agent, preventing it from accepting new runs' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiNoContentResponse({ description: 'Agent revoked.' })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  revoke(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    return this.agents.revoke(orgId, agentId, user.sub);
  }

  @Post(':agentId/rotate-session-token')
  @ApiOperation({ summary: 'Rotate the session token for an active agent' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ description: 'New session token.', schema: { type: 'object', properties: { sessionToken: { type: 'string' } } } })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  rotateSessionToken(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<{ sessionToken: string }> {
    return this.agents.rotateSessionToken(orgId, agentId, user.sub);
  }

  @Delete(':agentId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Permanently delete an agent' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiNoContentResponse({ description: 'Agent deleted.' })
  @RequirePermissions(PermissionENUM.AGENT_DELETE)
  delete(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    return this.agents.delete(orgId, agentId, user.sub);
  }
}
