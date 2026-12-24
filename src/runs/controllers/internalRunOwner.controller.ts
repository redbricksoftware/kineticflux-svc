import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { SseGatewayInternalGuard } from '../../artifacts/guards/sse-gateway-internal.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/**
 * Internal run-ownership lookup, consumed by the sse-gateway to gate run-event
 * subscriptions by run↔org ownership (security audit CRIT-G1). The gateway has
 * no DB access of its own (deliberately Redis-only); rather than duplicate the
 * TypeORM entity layer there, it calls this endpoint with its dedicated
 * SSE_GATEWAY_INTERNAL_TOKEN (falling back to legacy SVC_INTERNAL_TOKEN while
 * unset) and compares the returned organizationId against the orgId in the
 * SSE URL, rejecting on mismatch.
 *
 * This mirrors RunEventsService.assertOwnership's authoritative DB check, but
 * returns the org (rather than throwing) so the caller can do the comparison.
 *
 * Auth: SseGatewayInternalGuard (SSE_GATEWAY_INTERNAL_TOKEN bearer + HMAC,
 * with backwards-compatible fallback to SVC_INTERNAL_TOKEN when unset).
 * Read replica: a pure read with no write-then-read consistency concern.
 */
@ApiTags('internal')
@ApiBearerAuth()
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/runs')
@UseGuards(SseGatewayInternalGuard)
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class InternalRunOwnerController {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runsRepo: Repository<FlowRun>,
    // RES-SVC-12r: primary fallback for a replica miss. A browser opens its
    // EventSource the instant the run row is created, so this gate is one of the
    // most lag-exposed lookups in the service — and a spurious 404 here reads to
    // the sse-gateway as "unknown run", i.e. a denial, not a retry.
    @InjectRepository(FlowRun) private readonly runsPrimary: Repository<FlowRun>,
  ) {}

  @Get(':flowRunId/owner')
  @ApiOperation({ summary: 'Returns the organizationId that owns a flow run (sse-gateway ownership gate).' })
  async getOwner(@Param('flowRunId', new ParseUUIDPipe()) flowRunId: string): Promise<{ organizationId: string }> {
    // Cross-org by design: the sse-gateway has no org context of its own — it
    // calls this endpoint to RESOLVE the owning org from flowRunId, then
    // compares it against the org in the SSE URL. The `@cross-org:` marker
    // opts this QueryBuilder out of the dev/CI MissingOrgFilterGuard
    // (installMissingOrgFilterGuard); findOne() emitted the same unscoped SQL
    // but the guard only recognizes the marker on QueryBuilder-issued queries.
    const row = await findWithReplicaFallback('run_owner', this.runsRepo, this.runsPrimary, (repo) =>
      repo
        .createQueryBuilder('run')
        .comment('@cross-org: internal run-owner lookup (sse-gateway ownership gate) resolves org from flowRunId; no org context available')
        .select(['run.flowRunId', 'run.organizationId'])
        .where('run.flowRunId = :flowRunId', { flowRunId })
        .getOne(),
    );
    if (!row) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    return { organizationId: row.organizationId };
  }
}
