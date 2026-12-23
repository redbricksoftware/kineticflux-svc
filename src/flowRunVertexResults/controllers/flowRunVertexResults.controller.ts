import { BadRequestException, Controller, Get, Header, Param, ParseIntPipe, ParseUUIDPipe, Query, Res, UseFilters, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { LOOP_ITERATION_PATH_PATTERN, PermissionENUM } from '@kineticflux/shared-dto';
import { FlowRunVertexResultResponseDTO } from '../dto/flowRunVertexResultResponse.dto.js';
import type { DroppedLlmUsageRecordDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { GlobalExceptionFilter } from '../../exception.filter.js';
import { RESULTS_TRUNCATED_HEADER } from '../../httpHardening.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';

/**
 * GET /organizations/:orgId/runs/:flowRunId/vertex-results
 *
 * Lists durable per-vertex execution metadata for a single FlowRun. Read by
 * the run snapshot viewer to populate canvas border colors + the inspector
 * panel. Order is `eventSeq ASC` (insertion order). Not paginated in v1
 * (single run has at most ~hundreds of vertices in practice) — SVC-PERF-015:
 * capped server-side at VERTEX_RESULTS_LIST_CAP (default 5000) rows so a
 * pathological loop can't return an unbounded response. If there are more, the
 * answer has the header `X-Results-Truncated: true`.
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
  @ApiResponse({
    status: 200,
    type: [FlowRunVertexResultResponseDTO],
    description:
      'Array of FlowRunVertexResultResponseDTO ordered by eventSeq ASC. Rows with pendingEventSync=true carry placeholder status/timings — see the DTO; they come last. With the header X-Results-Truncated some iterations of loops are left out, failed ones last.',
  })
  @ApiResponse({ status: 403, description: 'Forbidden — run not in org or no FLOW_READ.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=15')
  @Get('vertex-results')
  async list(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Res({ passthrough: true }) res: Response): Promise<FlowRunVertexResultResponseDTO[]> {
    const { results, truncated } = await this.svc.listByRunId(orgId, flowRunId);
    if (truncated) res.setHeader(RESULTS_TRUNCATED_HEADER, 'true');
    return results;
  }

  @ApiOperation({ summary: 'List LLM-usage records dropped (unbillable) during a run' })
  @ApiResponse({ status: 200, description: 'Array of DroppedLlmUsageRecordDTO ordered by occurredAt ASC.' })
  @ApiResponse({ status: 403, description: 'Forbidden — run not in org or no FLOW_READ.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=15')
  @Get('dropped-usage')
  droppedUsageList(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<DroppedLlmUsageRecordDTO[]> {
    return this.droppedUsage.findByRunId(orgId, flowRunId);
  }

  /**
   * `iterationIndex` is optional and carries NO default (VERTEXFIX Task 6 —
   * it used to default to 0, which is now ambiguous with real loop iteration
   * 0). Absent means "non-loop vertex" and forwards `null` to the NULL-keyed
   * row; present must be a non-negative integer (loop iteration index).
   *
   * Back-compat: an explicit `?iterationIndex=0` request against a vertex
   * that only has a NULL-keyed (non-loop) row is NOT FOUND — 0 now
   * unambiguously means loop-iteration-0. Stale clients that still send 0 for
   * non-loop vertices 404 until they pick up the updated web build.
   *
   * `loopIterationPath` (R2) is the exact key both writers store, e.g. `2.0.7`.
   * Supply it to address ONE iteration of a NESTED loop, where several rows
   * share an `iterationIndex` and the index alone cannot tell them apart. When
   * omitted the lookup falls back to `iterationIndex`, so existing clients are
   * unaffected.
   */
  @ApiOperation({ summary: 'Get full I/O payload for a single vertex in a run' })
  @ApiResponse({ status: 200, description: '{ componentId, inputPayload, outputPayload, payloadPurgedAt }' })
  @ApiResponse({ status: 400, description: 'iterationIndex was negative, or loopIterationPath was malformed.' })
  @ApiResponse({ status: 404, description: 'Vertex result not found.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @Header('Cache-Control', 'private, max-age=60')
  @Get('vertex-results/:vertexId/payload')
  async getPayload(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Param('vertexId') vertexId: string,
    @Query('iterationIndex', new ParseIntPipe({ optional: true })) iterationIndex: number | undefined,
    @Query('loopIterationPath') loopIterationPath?: string,
  ) {
    if (iterationIndex !== undefined && iterationIndex < 0) {
      throw new BadRequestException('iterationIndex must be a non-negative integer');
    }
    // Same pattern the DTO enforces on the write side, so a value that could
    // never have been stored is a 400 rather than a silent 404.
    if (loopIterationPath !== undefined && !LOOP_ITERATION_PATH_PATTERN.test(loopIterationPath)) {
      throw new BadRequestException('loopIterationPath must be dot-separated non-negative integers, e.g. "2.0.7", with the tag of the loop in front when there is one');
    }
    return this.svc.findPayload(orgId, flowRunId, vertexId, iterationIndex ?? null, loopIterationPath ?? null);
  }
}
