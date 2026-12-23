import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProperty, ApiResponse, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { FlowRun, PermissionENUM, RunChainEntryDTO } from '@kineticflux/shared-dto';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { OrgRunRateLimitGuard } from '../guards/org-run-rate-limit.guard.js';
import { BulkRerunRequestDTO, BulkRerunResponseDTO, RerunFailedRequestDTO } from '../dto/bulkRerun.dto.js';
import { FlowFilterOptionDTO } from '../dto/flowFilterOption.dto.js';
import { ListRunsQueryDTO } from '../dto/listRuns.dto.js';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto.js';
import { RunsBulkRerunService } from '../services/runsBulkRerun.service.js';
import { RunsCancelService } from '../services/runsCancel.service.js';
import { RunsChainService } from '../services/runsChain.service.js';
import { RunsQueryService } from '../services/runsQuery.service.js';
import { RunsRerunService } from '../services/runsRerun.service.js';
import { RunStatusENUM } from '@kineticflux/shared-dto';

class RerunResponseDTO {
  @ApiProperty({ description: 'Id of the newly-enqueued rerun', example: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10', type: String, format: 'uuid' })
  flowRunId!: string;
}

class CancelResponseDTO {
  @ApiProperty({ description: 'Id of the cancelled run', example: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10', type: String, format: 'uuid' })
  flowRunId!: string;

  @ApiProperty({ enum: RunStatusENUM, enumName: 'RunStatusENUM', description: 'New run status after the cancel call', example: RunStatusENUM.CANCELLED })
  status!: RunStatusENUM;
}

@ApiTags('Runs')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@Controller('organizations/:orgId/runs')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class RunsController {
  constructor(
    private readonly rerun: RunsRerunService,
    private readonly bulkRerun: RunsBulkRerunService,
    private readonly cancel: RunsCancelService,
    private readonly query: RunsQueryService,
    private readonly chain: RunsChainService,
  ) {}

  @Post(':flowRunId/rerun')
  @ApiOperation({
    summary: 'Rerun a finished flow run',
    description:
      "Enqueues a new flow run in the same chain as the source run. body.inputs is an API-only escape hatch (the UI never sends it): when supplied, it is a third input mode that bypasses BOTH input-mode gates (NO_ORIGINAL_INPUTS, FLOW_REQUIRES_INPUT) and their default-resolution logic entirely, and is used as the run's inputs as-is — enqueue's own callable-interface validation still applies (422 on a shape mismatch). Without body.inputs, inputMode chooses ORIGINAL (replay the stored inputs) or NONE (run without input); defaults to ORIGINAL when the source run has stored inputs, else NONE. versionMode chooses CURRENT (the published version) or ORIGINAL (the exact historical snapshot this run executed); defaults to CURRENT. Carries the original run's timeoutSeconds/priorityTier/autoRetry/maxRetries and stamps rootFlowRunId to chain reruns together. Emits run.enqueued. Requires FLOW_EXECUTE.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Source flow-run id to rerun' })
  @ApiOkResponse({ type: RerunResponseDTO, description: 'The newly-enqueued rerun.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body, or NO_ORIGINAL_INPUTS (inputMode=ORIGINAL but the source run stored no inputs).' })
  @ApiNotFoundResponse({ description: 'Source flow run not found in this organization, or its flow has been deleted.' })
  @ApiResponse({ status: 409, description: 'Gate failure: RUN_NOT_TERMINAL, PARTIAL_RUN_NOT_RERUNNABLE, FLOW_REQUIRES_INPUT, FLOW_NOT_PUBLISHED, or ORIGINAL_VERSION_UNAVAILABLE.' })
  @ApiResponse({ status: 429, description: 'Per-org enqueue rate limit exceeded (ORG_RUN_RATE_LIMIT_EXCEEDED).' })
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  // SECURITY (SVC-SEC-049/208): single rerun reaches the same BullMQ enqueue
  // path as runFlow but previously carried no per-org rate cap. rerun-bulk and
  // rerun-failed deliberately do NOT get this guard — RunsBulkRerunService
  // debits N tokens itself (see runsBulkRerun.service.ts), weighted by the
  // actual number of runs the call resolves to re-enqueue; stacking this
  // guard on those routes too would double-debit.
  @UseGuards(OrgRunRateLimitGuard)
  async rerunRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: RerunRunRequestDTO, @CurrentUser() user: RequestUser): Promise<{ flowRunId: string }> {
    const run = await this.rerun.rerun(orgId, flowRunId, body, user?.sub);
    return { flowRunId: run.flowRunId };
  }

  @Post('rerun-bulk')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Bulk rerun multiple flow runs',
    description:
      'Enqueues reruns for the specified flow runs. Only runs in a terminal status (FAILED, TIMED_OUT, CANCELLED) can be rerun. A run that was rerun already is rejected (ALREADY_RERUN), so the same request can be sent again. Returns accepted (new run IDs) and rejected (with reasons). Max 100 IDs per call. Requires FLOW_EXECUTE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiResponse({ status: 202, type: BulkRerunResponseDTO, description: 'Bulk rerun results.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiResponse({ status: 429, description: 'Per-org enqueue rate limit exceeded (ORG_RUN_RATE_LIMIT_EXCEEDED) — RunsBulkRerunService debits N tokens for this call before doing any DB/queue work.' })
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  // No @UseGuards(OrgRunRateLimitGuard) here — see rerunRun's comment. This
  // route's rate enforcement lives in RunsBulkRerunService.rerunBulk, weighted
  // by flowRunIds.length (SVC-SEC-049/208).
  rerunBulk(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() body: BulkRerunRequestDTO, @CurrentUser() user: RequestUser): Promise<BulkRerunResponseDTO> {
    return this.bulkRerun.rerunBulk(orgId, body.flowRunIds, user?.sub);
  }

  @Post('flows/:flowId/rerun-failed')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Rerun all failed runs for a flow within a time window',
    description:
      'Finds all runs in a terminal status (FAILED, TIMED_OUT, CANCELLED) for the given flow within the time window and re-enqueues those that were not rerun already, the oldest first. Defaults to last 24 hours. Max 500 runs per call: call again for the rest. Requires FLOW_EXECUTE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id to rerun failed runs for' })
  @ApiResponse({ status: 202, type: BulkRerunResponseDTO, description: 'Rerun-failed results.' })
  @ApiBadRequestResponse({ description: 'Validation failure on the request body.' })
  @ApiResponse({
    status: 429,
    description: 'Per-org enqueue rate limit exceeded (ORG_RUN_RATE_LIMIT_EXCEEDED) — weighted by the number of terminal runs found in the window (up to 500), debited by RunsBulkRerunService.rerunBulk before enqueueing any of them.',
  })
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  // Same as rerunBulk: no route-level guard — this delegates straight into
  // RunsBulkRerunService.rerunBulk (SVC-SEC-208's exact "500 runs/call"
  // amplification path), which is the single N-weighted debit point shared
  // by both routes.
  rerunFailed(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: RerunFailedRequestDTO, @CurrentUser() user: RequestUser): Promise<BulkRerunResponseDTO> {
    const since = body.since ? new Date(body.since) : new Date(Date.now() - 24 * 60 * 60 * 1000);
    const until = body.until ? new Date(body.until) : new Date();
    return this.bulkRerun.rerunFailed(orgId, flowId, since, until, user?.sub);
  }

  @Post(':flowRunId/cancel')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Cancel a queued or running flow run',
    description: 'Signals the worker to abort this run. The transition to CANCELLED is asynchronous; the response reflects the run status at request time. Emits run.cancelRequested. Requires FLOW_EXECUTE.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id to cancel' })
  @ApiResponse({ status: 202, type: CancelResponseDTO, description: 'Cancel request accepted.' })
  @ApiNotFoundResponse({ description: 'Flow run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_EXECUTE)
  cancelRun(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @CurrentUser() user: RequestUser): Promise<{ flowRunId: string; status: RunStatusENUM }> {
    return this.cancel.cancel(orgId, flowRunId, user.sub);
  }

  @Get('flow-filter-options')
  @ApiOperation({
    summary: 'List flows that have runs (for Logs filter)',
    description: 'Returns every flow in this organization that has at least one FlowRun, including soft-deleted flows. Used by the Logs page filter dropdown. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: [FlowFilterOptionDTO] })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  listFlowFilterOptions(@Param('orgId', ParseUUIDPipe) organizationId: string): Promise<FlowFilterOptionDTO[]> {
    return this.query.listFlowFilterOptions(organizationId);
  }

  @Get(':flowRunId/chain')
  @ApiOperation({
    summary: 'Get the rerun chain for a flow run',
    description:
      "Returns every run in the same rerun chain as flowRunId (the root plus all of its reruns), oldest-first by enqueuedAt. Works from any member of the chain — a rerun's id and its root's id return the same chain. Falls back to a one-hop parent walk for runs reruned before rootFlowRunId existed (spec 2026-07-18-rerun-ux D4/Rollout). A chainless run returns a single-entry array containing itself. Requires FLOW_READ.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Any flow-run id belonging to the chain' })
  @ApiOkResponse({ type: [RunChainEntryDTO], description: 'The rerun chain, oldest-first.' })
  @ApiNotFoundResponse({ description: 'Flow run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  getChain(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<RunChainEntryDTO[]> {
    return this.chain.getChain(orgId, flowRunId);
  }

  @Get(':flowRunId')
  @ApiOperation({
    summary: 'Get a flow run by id',
    description:
      'Returns the run row including status, attempt counters, the rerun-preflight `rerunOptions` (spec D7 — mirrors the gates POST :flowRunId/rerun enforces server-side, so the UI never offers an action the rerun endpoint would reject), and (when terminal) the result/error JSON. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow-run id' })
  @ApiOkResponse({ type: FlowRun, description: 'The requested flow run.' })
  @ApiNotFoundResponse({ description: 'Flow run not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  get(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<FlowRun> {
    // includeRerunOptions: true — this is the single-row REST detail route; the
    // MCP wait-for-run/get-run-status tools call RunsQueryService.get() directly
    // and deliberately leave it unset (they poll every ~1.5s and never read the
    // field — see runsQuery.service.ts).
    return this.query.get(orgId, flowRunId, { includeRerunOptions: true });
  }

  @Get()
  @ApiOperation({
    summary: 'List flow runs for an organization',
    description: 'Returns flow runs scoped to the org, optionally filtered by flowId, status, and exhausted (DLQ view). Org-scoped via the orgId path param. Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ type: [FlowRun], description: 'List of flow runs matching the filters.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  list(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: ListRunsQueryDTO): Promise<FlowRun[]> {
    return this.query.list(orgId, q);
  }
}
