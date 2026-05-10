import { Body, Controller, Delete, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards, Version } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBody, ApiCookieAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { PermissionENUM, TestRunRequestDTO, TestRunResponseDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequireAllPermissions } from '../../auth/decorators/permissions.decorator';
import { TemplateTestRunService } from '../services/templateTestRun.service';
import { buildTemplateCaller } from './buildTemplateCaller';
import type { AuthedRequest } from './buildTemplateCaller';

@ApiTags('Templates')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permissions for this org.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/flows')
export class TemplateTestRunController {
  constructor(private readonly service: TemplateTestRunService) {}

  @ApiOperation({
    summary: 'Kick off an ephemeral test run for a template graph',
    description: 'Creates an ephemeral Flow + FlowVersion + FlowRun for the provided graph and enqueues it. Returns the runId and ephemeralFlowId. Requires both TEMPLATE_EDIT and FLOW_EXECUTE on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiBody({ type: TestRunRequestDTO })
  @ApiCreatedResponse({ type: TestRunResponseDTO, description: 'Test run kicked off.' })
  @ApiBadRequestResponse({ description: 'Validation failure.' })
  @ApiNotFoundResponse({ description: 'Template not found.' })
  @RequireAllPermissions([PermissionENUM.TEMPLATE_EDIT, PermissionENUM.FLOW_EXECUTE])
  @Version('1')
  @HttpCode(201)
  @Post('test-run')
  async kickoff(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: TestRunRequestDTO, @Req() req: AuthedRequest): Promise<TestRunResponseDTO> {
    const caller = buildTemplateCaller(req);
    return this.service.kickoff(orgId, body.templateId, body.graph, caller);
  }

  @ApiOperation({
    summary: 'Delete an ephemeral test-run flow',
    description:
      'Removes the ephemeral Flow, FlowVersion, and FlowRun rows created by a test-run kickoff. Returns 404 if the target flow is not ephemeral (prevents accidental deletion of real flows). Requires both TEMPLATE_EDIT and FLOW_EXECUTE on the org.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Ephemeral flow id to delete.' })
  @ApiNoContentResponse({ description: 'Ephemeral flow deleted.' })
  @ApiNotFoundResponse({ description: 'Flow not found or is not ephemeral.' })
  @RequireAllPermissions([PermissionENUM.TEMPLATE_EDIT, PermissionENUM.FLOW_EXECUTE])
  @Version('1')
  @HttpCode(204)
  @Delete(':flowId/ephemeral')
  async deleteEphemeral(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<void> {
    const flow = await this.service.findFlowOrThrow(flowId);
    if (flow.organizationId !== orgId) {
      throw new NotFoundException();
    }
    if (!flow.isEphemeralTestRun) {
      throw new NotFoundException('Flow is not an ephemeral test-run flow');
    }
    await this.service.deleteEphemeralFlow(flowId);
  }
}
