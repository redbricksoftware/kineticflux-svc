import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { FlowDiagnosis, PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RunDiagnosisDTO } from '../dto/runDiagnosis.dto.js';
import { ListFlowDiagnosesQueryDTO } from '../dto/listFlowDiagnoses.dto.js';
import { DiagnosisQueryService } from '../services/diagnosisQuery.service.js';

/**
 * AUTODIAG task 5 — the two diagnosis read endpoints.
 *
 * IMPORTANT (shadowing): `runs/:flowRunId/diagnosis` lives on THIS
 * controller, not on RunsController (which owns the catch-all
 * `GET organizations/:orgId/runs/:flowRunId`) or RunInspectorController
 * (which owns `organizations/:orgId/runs/:flowRunId/{error,vertices/...}`).
 * See `../flowDiagnosisRouting.smoke.int-spec.ts` for the live-HTTP proof
 * that this route is actually reachable and not swallowed by either of
 * those. That spec ALSO measures (and documents why) RunsModule's routes
 * actually land on the Express router stack BEFORE this controller's —
 * despite FlowDiagnosisModule's earlier top-level position in
 * app.module.ts's `imports` array — because AssistModule (imported even
 * earlier) transitively imports RunsModule. It does not matter for
 * correctness here (Express matches by exact segment structure, not
 * registration order), but is recorded there as the real governing fact
 * rather than an untested assumption.
 */
@ApiTags('Flow Diagnosis')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks FLOW_READ permission for this organization.' })
@Controller('organizations/:orgId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowDiagnosisController {
  constructor(private readonly diagnosisQuery: DiagnosisQueryService) {}

  @Get('runs/:flowRunId/diagnosis')
  @ApiOperation({
    summary: 'Get the diagnosis for a flow run',
    description:
      "Returns this run's own diagnosis if one exists (any status — relation: OWN). Otherwise falls back to a COMPLETED diagnosis of the flow (relation: LATEST_FOR_FLOW): the most recent one of the same error (isSameError: true), else the most recent one (isSameError: false), so the canvas banner/run detail can still show useful context for a run that never triggered its own diagnosis. 404s when neither exists. Requires FLOW_READ.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id' })
  @ApiOkResponse({ type: RunDiagnosisDTO, description: "The run's own diagnosis, or the flow's latest completed diagnosis as a fallback." })
  @ApiNotFoundResponse({ description: 'Flow run not found in this organization, or no diagnosis exists for it or its flow.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  getForRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<RunDiagnosisDTO> {
    return this.diagnosisQuery.getForRun(orgId, flowRunId);
  }

  @Get('flows/:flowId/diagnoses')
  @ApiOperation({
    summary: 'List recent diagnoses for a flow',
    description: "Returns this flow's diagnoses newest-first (any status). Out-of-range limit values are clamped to 1-50 (default 10) rather than rejected; a non-numeric limit is still a 400. Requires FLOW_READ.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id' })
  @ApiOkResponse({ type: [FlowDiagnosis], description: "The flow's diagnoses, newest first." })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  listForFlow(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Query() q: ListFlowDiagnosesQueryDTO): Promise<FlowDiagnosis[]> {
    return this.diagnosisQuery.listForFlow(orgId, flowId, q.limit);
  }
}
