import { pipeline } from 'node:stream/promises';
import { Controller, Get, Logger, Param, ParseUUIDPipe, Res, UseGuards } from '@nestjs/common';
import { ApiBadGatewayResponse, ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { StepTraceService } from '../services/stepTrace.service.js';

/** Neither a store that falls silent nor a reader that stops taking holds the connections longer. */
const MAX_DURATION_MS = 5 * 60_000;

@ApiTags('artifacts')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/runs/:flowRunId/step-trace')
export class StepTraceController {
  private readonly logger = new Logger(StepTraceController.name);

  constructor(private readonly traces: StepTraceService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_READ)
  @ApiOperation({ summary: 'The step trace of a finished run, one JSON object per line', description: 'Streamed. A connection that breaks off means that the trace is not complete. Requires FLOW_READ.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiProduces('application/x-ndjson')
  @ApiOkResponse({ description: 'The lines of the trace.', schema: { type: 'string' } })
  @ApiNotFoundResponse({ description: 'The run has no trace in this organization, or it has expired.' })
  @ApiBadGatewayResponse({ description: 'The store did not answer. Retry.' })
  async read(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Res() res: Response): Promise<void> {
    const left = new AbortController();
    res.once('close', () => left.abort());
    if (res.destroyed) return;
    const signal = AbortSignal.any([left.signal, AbortSignal.timeout(MAX_DURATION_MS)]);

    let trace: Awaited<ReturnType<StepTraceService['open']>>;
    try {
      trace = await this.traces.open(orgId, flowRunId, signal);
    } catch (err) {
      if (left.signal.aborted) return;
      throw err;
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    if (trace.bytes !== undefined) res.setHeader('Content-Length', trace.bytes);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      await pipeline(trace.body, res, { signal });
    } catch (err) {
      // The pipeline has closed both ends, so the reader sees that something is missing.
      if (!left.signal.aborted) this.logger.warn(`step trace of run ${flowRunId} broke off: ${(err as Error).message}`);
    }
  }
}
