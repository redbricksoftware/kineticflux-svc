import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/**
 * Internal run-ownership lookup, consumed by the sse-gateway to gate run-event
 * subscriptions by run↔org ownership (security audit CRIT-G1). The gateway has
 * no DB access of its own (deliberately Redis-only); rather than duplicate the
 * TypeORM entity layer there, it calls this endpoint with its SVC_INTERNAL_TOKEN
 * and compares the returned organizationId against the orgId in the SSE URL,
 * rejecting on mismatch.
 *
 * This mirrors RunEventsService.assertOwnership's authoritative DB check, but
 * returns the org (rather than throwing) so the caller can do the comparison.
 *
 * Auth: InternalRunnerGuard (SVC_INTERNAL_TOKEN bearer + HMAC).
 * Read replica: a pure read with no write-then-read consistency concern.
 */
@ApiTags('internal')
@ApiBearerAuth()
@Controller('internal/runs')
@UseGuards(InternalRunnerGuard)
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class InternalRunOwnerController {
  constructor(@InjectRepository(FlowRun, 'read') private readonly runsRepo: Repository<FlowRun>) {}

  @Get(':flowRunId/owner')
  @ApiOperation({ summary: 'Returns the organizationId that owns a flow run (sse-gateway ownership gate).' })
  async getOwner(@Param('flowRunId', new ParseUUIDPipe()) flowRunId: string): Promise<{ organizationId: string }> {
    const row = await this.runsRepo.findOne({
      where: { flowRunId },
      select: { organizationId: true },
    });
    if (!row) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    return { organizationId: row.organizationId };
  }
}
