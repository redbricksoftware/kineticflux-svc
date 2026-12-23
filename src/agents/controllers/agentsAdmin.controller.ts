// svc/src/agents/controllers/agentsAdmin.controller.ts
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AgentDeliveredSecretDto, AgentEnrolmentCodeResponseDto, AgentRegistrationResponseDto, CreateAgentDto, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequireAllPermissions, RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { AgentDetailDTO } from '../dto/agentDetail.dto.js';
import { AgentSecretDeliveryDTO, SetAgentSecretDeliveryDTO } from '../dto/agentSecretDelivery.dto.js';
import { actingUserOf, type ActingRequest, evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { type AgentCaller, AgentsService } from '../services/agents.service.js';

function callerOf(request: ActingRequest, organizationId: string): AgentCaller {
  const user = actingUserOf(request);
  return { managesSecrets: user !== undefined && evaluateUserPermissions(user, organizationId, { requireAll: [PermissionENUM.SECRET_MANAGE] }) };
}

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
  @ApiOperation({
    summary: 'Create an agent for the organization',
    description: 'The key that the agent sends when it registers counts only when the caller has SECRET_MANAGE too. Without it the agent works, but gets no saved secrets until somebody with that permission makes an enrolment code.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiResponse({ status: 201, type: AgentRegistrationResponseDto, description: 'Agent created with one-time registration token.' })
  @RequirePermissions(PermissionENUM.AGENT_CREATE)
  create(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: CreateAgentDto, @CurrentUser() user: RequestUser, @Req() req: ActingRequest): Promise<AgentRegistrationResponseDto> {
    return this.agents.create(orgId, body, user.sub, callerOf(req, orgId));
  }

  @Get()
  @ApiOperation({ summary: 'List agents for the organization' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ type: [AgentDetailDTO], description: 'List of agents in the organization.' })
  @RequirePermissions(PermissionENUM.AGENT_READ)
  list(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<AgentDetailDTO[]> {
    return this.agents.list(orgId);
  }

  // Before ':agentId', which would take the word for an id.
  @Get('secret-delivery')
  @ApiOperation({ summary: 'Whether saved secrets are sent to the agents of the organization, and which agents have no key yet' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ type: AgentSecretDeliveryDTO })
  @RequirePermissions(PermissionENUM.AGENT_READ)
  secretDelivery(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<AgentSecretDeliveryDTO> {
    return this.agents.secretDelivery(orgId);
  }

  @Put('secret-delivery')
  @ApiOperation({ summary: 'Turn the sending of saved secrets to agents on or off', description: 'Off by default. Requires AGENT_UPDATE and SECRET_MANAGE. Each secret must also be allowed on agents.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ type: AgentSecretDeliveryDTO })
  @RequireAllPermissions([PermissionENUM.AGENT_UPDATE, PermissionENUM.SECRET_MANAGE])
  setSecretDelivery(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: SetAgentSecretDeliveryDTO, @CurrentUser() user: RequestUser): Promise<AgentSecretDeliveryDTO> {
    return this.agents.setSecretDelivery(orgId, body.enabled, user.sub);
  }

  @Post(':agentId/enrolment-code')
  @HttpCode(200)
  @ApiOperation({ summary: 'Make a one-time code with which a registered agent enrols its key, or a new key', description: 'Requires AGENT_UPDATE and SECRET_MANAGE: whoever enrols a key gets the saved secrets of the runs.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ type: AgentEnrolmentCodeResponseDto, description: 'The code, shown once.' })
  @RequireAllPermissions([PermissionENUM.AGENT_UPDATE, PermissionENUM.SECRET_MANAGE])
  createEnrolmentCode(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string, @CurrentUser() user: RequestUser): Promise<AgentEnrolmentCodeResponseDto> {
    return this.agents.createEnrolmentCode(orgId, agentId, user.sub);
  }

  @Delete(':agentId/key')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove the key of an agent',
    description: 'For an agent that was set back to a version that does not sign. It gets no saved secrets then, and connection credentials for its session alone. Requires AGENT_UPDATE and SECRET_MANAGE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiNoContentResponse({ description: 'The agent has no key.' })
  @RequireAllPermissions([PermissionENUM.AGENT_UPDATE, PermissionENUM.SECRET_MANAGE])
  removeKey(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string, @CurrentUser() user: RequestUser): Promise<void> {
    return this.agents.removeKey(orgId, agentId, user.sub);
  }

  @Get(':agentId/delivered-secrets')
  @ApiOperation({ summary: 'Which secrets an agent has received, also of connections', description: 'A revoke does not take them back: change their values. Names only, never values.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ type: [AgentDeliveredSecretDto] })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  deliveredSecrets(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string): Promise<AgentDeliveredSecretDto[]> {
    return this.agents.deliveredSecrets(orgId, agentId);
  }

  @Get(':agentId')
  @ApiOperation({ summary: 'Get agent detail' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ type: AgentDetailDTO, description: 'Agent detail.' })
  @RequirePermissions(PermissionENUM.AGENT_READ)
  findOne(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string): Promise<AgentDetailDTO> {
    return this.agents.findOne(orgId, agentId);
  }

  @Post(':agentId/regenerate-registration-token')
  @HttpCode(200)
  @ApiOperation({ summary: 'Regenerate the one-time registration token for an agent' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ type: AgentRegistrationResponseDto, description: 'New one-time registration token.' })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  regenerateRegistrationToken(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string, @CurrentUser() user: RequestUser, @Req() req: ActingRequest): Promise<AgentRegistrationResponseDto> {
    return this.agents.regenerateRegistrationToken(orgId, agentId, user.sub, callerOf(req, orgId));
  }

  @Post(':agentId/revoke')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke an agent, preventing it from accepting new runs' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiNoContentResponse({ description: 'Agent revoked.' })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  revoke(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string, @CurrentUser() user: RequestUser): Promise<void> {
    return this.agents.revoke(orgId, agentId, user.sub);
  }

  @Post(':agentId/rotate-session-token')
  @HttpCode(200)
  @ApiOperation({ summary: 'Rotate the session token for an active agent' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiOkResponse({ description: 'New session token.', schema: { type: 'object', properties: { sessionToken: { type: 'string' } } } })
  @RequirePermissions(PermissionENUM.AGENT_UPDATE)
  rotateSessionToken(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string, @CurrentUser() user: RequestUser): Promise<{ sessionToken: string }> {
    return this.agents.rotateSessionToken(orgId, agentId, user.sub);
  }

  @Delete(':agentId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Permanently delete an agent' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'agentId', type: String, format: 'uuid', description: 'Agent id' })
  @ApiNoContentResponse({ description: 'Agent deleted.' })
  @RequirePermissions(PermissionENUM.AGENT_DELETE)
  delete(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('agentId', ParseUUIDPipe) agentId: string, @CurrentUser() user: RequestUser): Promise<void> {
    return this.agents.delete(orgId, agentId, user.sub);
  }
}
