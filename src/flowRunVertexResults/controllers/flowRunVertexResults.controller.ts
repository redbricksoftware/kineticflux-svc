import { Controller, DefaultValuePipe, Get, Header, Param, ParseIntPipe, ParseUUIDPipe, Query, UseFilters, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { FlowRunVertexResultDTO, PermissionENUM } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageRecordDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { GlobalExceptionFilter } from '../../exception.filter.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';

/**
 * GET /organizations/:orgId/runs/:flowRunId/vertex-results
 *
 * Lists durable per-vertex execution metadata for a single FlowRun. Read by
 * the run snapshot viewer to populate canvas border colors + the inspector
 * panel. Order is `eventSeq ASC` (insertion order). Not paginated in v1
 * (single run has at most ~hundreds of vertices in practice).
 *
 * Permission: FLOW_READ — matches the existing run inspector controller's
 * read endpoints (the spec said "RUN_VIEW or FLOW_READ if that's existing
 * parity"; FLOW_READ is the existing parity).
 */
@ApiTags('Runs')
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseFilters(GlobalExceptionFilter)
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/runs/:flowRunId')
export class FlowRunVertexResultsController {
  constructor(
    private readonly svc: FlowRunVertexResultService,
    private readonly droppedUsage: DroppedLlmUsageService,
  ) {}

  @ApiOperation({ summary: 'List durable per-vertex execution metadata for a run' })
  @ApiResponse({ status: 200, type: [FlowRunVertexResultDTO], description: 'Array of FlowRunVertexResultDTO ordered by eventSeq ASC.' })
  @ApiResponse({ status: 403, description: 'Forbidden — run not in org or no FLOW_READ.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=15')
  @Get('vertex-results')
  list(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<FlowRunVertexResultDTO[]> {
    return this.svc.findByRunId(orgId, flowRunId);
  }

  @ApiOperation({ summary: 'List LLM-usage records dropped (unbillable) during a run' })
  @ApiResponse({ status: 200, description: 'Array of DroppedLlmUsageRecordDTO ordered by occurredAt ASC.' })
  @ApiResponse({ status: 403, description: 'Forbidden — run not in org or no FLOW_READ.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=15')
  @Get('dropped-usage')
  droppedUsageList(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
  ): Promise<DroppedLlmUsageRecordDTO[]> {
    return this.droppedUsage.findByRunId(orgId, flowRunId);
  }

  @ApiOperation({ summary: 'Get full I/O payload for a single vertex in a run' })
  @ApiResponse({ status: 200, description: '{ inputPayload, outputPayload, payloadPurgedAt }' })
  @ApiResponse({ status: 404, description: 'Vertex result not found.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=60')
  @Get('vertex-results/:vertexId/payload')
  getPayload(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Param('vertexId') vertexId: string, @Query('iterationIndex', new DefaultValuePipe(0), ParseIntPipe) iterationIndex: number) {
    return this.svc.findPayload(orgId, flowRunId, vertexId, iterationIndex);
  }
}
