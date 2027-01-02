import { Body, Controller, HttpCode, Inject, Logger, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { FlowRun, PostRunTerminalDTO } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { inPlaceOf, whoCancelledRun } from '../../shared/runCancelRequest.js';
import { runEnded, type RunEndedEventPayload, workerSentRunFinished } from '../runTerminalEvent.js';
import { mapStatusToEventName } from '../runStatusEvent.util.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

/** TTL for the emit-once idempotency marker (24 hours). */
const TERMINAL_EMIT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Internal endpoint posted by the runner-worker after writing a terminal
 * FlowRun.status to the DB. Fires the matching KFEventEmitterV2 event so
 * in-process consumers (`runStatus.consumer.ts`, `templateTestRun.service.ts`)
 * run.
 *
 * Auth: InternalRunnerGuard (SVC_INTERNAL_TOKEN bearer).
 * Spec: meta/docs/superpowers/specs/2026-05-10-runner-terminal-events-bridge-design.md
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
@UseGuards(InternalRunnerGuard)
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class InternalRunTerminalController {
  private readonly log = new Logger(InternalRunTerminalController.name);

  constructor(
    // SECURITY/CORRECTNESS (audit M10): read from the PRIMARY writer, not the
    // 'read' replica. The runner has just written the terminal FlowRun row and
    // immediately POSTs here; a lagging replica may not yet see that write,
    // which would 404 and silently drop the terminal event. Same
    // read-modify-write-on-replica anti-pattern as C1.
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    private readonly events: KFEventEmitterV2,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  @Post(':flowRunId/terminal')
  @HttpCode(204)
  @ApiOperation({ summary: 'Runner posts a terminal status; svc emits the event.' })
  async postTerminal(@Param('flowRunId', new ParseUUIDPipe()) flowRunId: string, @Body() body: PostRunTerminalDTO): Promise<void> {
    // SECURITY (audit 2026-05-21 svc-Vuln-3 + XC-org-scoping-F2):
    // Resolve the FlowRun by flowRunId ALONE — do NOT use body.organizationId
    // as a lookup predicate. A compromised runner / leaked SVC_INTERNAL_TOKEN
    // must not be able to cross-org by passing a different org's id in the
    // body (XC-org-scoping-F2). Using body.organizationId as the WHERE clause
    // means a mismatched body org silently 404s instead of finding the real run
    // and validating, which could swallow legitimate terminal events.
    //
    // If a body.organizationId is present, we cross-check it against the row
    // after the fetch so a runner bug sending the wrong org fails loudly rather
    // than silently dropping the event (consistent with the DTO doc comment).
    //
    // Resolve flowId and flowName from the DB row (not from the request body)
    // to prevent attacker-controlled values from reaching the event payload
    // (same DB-row-of-truth pattern as run-artifacts-internal.controller.ts).
    // Cross-org by design (see comment above): resolved by flowRunId ALONE.
    // The `@cross-org:` marker opts this QueryBuilder out of the dev/CI
    // MissingOrgFilterGuard (installMissingOrgFilterGuard) — findOne() with no
    // organizationId predicate emits the exact same unscoped SQL, but the guard
    // only recognizes the marker on QueryBuilder-issued queries, not findOne().
    // createQueryBuilder().getOne() applies the same automatic
    // `deletedDate IS NULL` filtering (main alias + leftJoinAndSelect-ed
    // relations) that findOne()/relations:{flow:true} does, so soft-delete
    // semantics are unchanged.
    const row = await this.runsRepo
      .createQueryBuilder('run')
      .comment('@cross-org: internal runner terminal bridge — run resolved by PK per XC-org-scoping-F2; org cross-checked against row after fetch')
      .leftJoinAndSelect('run.flow', 'flow')
      .where('run.flowRunId = :flowRunId', { flowRunId })
      .getOne();
    if (row && body.organizationId && row.organizationId !== body.organizationId) {
      // Log the mismatch server-side for diagnosability, but return 404 to the
      // caller — same "merge cross-org and not-found into a single opaque error"
      // posture used by the REST cancel endpoint (runsCancel.service.ts).
      this.log.warn('terminal POST organizationId mismatch', {
        flowRunId,
        rowOrgId: row.organizationId,
        bodyOrgId: body.organizationId,
      });
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    if (!row) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // The runner has written the status before it posts. So this is a late repeat, of a run that went on
    // since, and nothing ended now. 204, as sending it again changes nothing.
    if ((row.status as string) !== body.status) {
      this.log.warn(`terminal POST: flowRunId=${flowRunId} status=${body.status}, and the run is ${row.status}: no event`, { flowRunId });
      return;
    }

    const eventName = mapStatusToEventName(body.status);
    const canceller = eventName === 'run.cancelled' ? await whoCancelledRun(this.redis, flowRunId) : null;
    const payload: RunEndedEventPayload = {
      ...runEnded(row, { type: body.errorType, message: body.errorMessage }),
      ...(canceller ? { actorUserId: canceller.actorUserId } : {}),
      // A runner older than 2026-12 does not say it.
      ...((body.runFinishedSent ?? workerSentRunFinished(body.errorType)) ? { runFinishedSent: true } : {}),
    };

    // PATTERN-IDEMPOTENT: emit-once marker prevents double-emission on runner
    // retry. SET NX returns 'OK' only when the key did not previously exist —
    // only the first call proceeds to emit; subsequent retries see null and
    // return 204 without re-emitting the event. The 24-hour TTL auto-cleans the
    // marker so storage does not grow unbounded.
    //
    // KEYED BY (flowRunId, status): the dedup target is a *retried* terminal
    // POST, which always carries the same status. A run reaches exactly one
    // terminal status, so in production this is equivalent to keying by
    // flowRunId alone — but scoping by status avoids suppressing a genuinely
    // distinct terminal transition for the same run id (e.g. the run-recovered
    // flow, where a SUCCEEDED terminal must still emit even though a prior
    // FAILED terminal for that id already emitted). A flowRunId-only marker
    // would silently swallow that second, different event.
    //
    // FAIL-OPEN-TO-EMIT: if Redis is unavailable we proceed to emit anyway.
    // A duplicate terminal event is tolerable (all consumers are idempotent);
    // a lost terminal event is not (the DB status is already written, so
    // in-process consumers miss a run-completed/failed/etc. notification).
    // Only suppress the emit when SET definitively returns null (confirmed
    // prior emit — key exists, Redis is healthy).
    const markerKey = `kf:run-terminal-emitted:${flowRunId}:${body.status}`;
    let acquired: string | null;
    try {
      acquired = await this.redis.set(markerKey, '1', 'PX', TERMINAL_EMIT_TTL_MS, 'NX');
    } catch {
      this.log.warn('emit-once marker unavailable (Redis error) — emitting anyway (fail-open)', { flowRunId });
      acquired = 'OK'; // treat as first emit
    }
    if (!acquired) {
      // Duplicate POST from a runner retry — respond idempotently without re-emitting.
      this.log.log(`terminal POST duplicate (emit-once marker present): flowRunId=${flowRunId} status=${body.status} — skipping re-emit`);
      return;
    }

    this.log.log(`terminal POST: flowRunId=${flowRunId} status=${body.status} → emit ${eventName}`);
    try {
      const emit = () => this.events.sendMessage(eventName, payload);
      await (canceller ? inPlaceOf(canceller, emit) : emit());
    } catch (err) {
      // RES-SVC-12: the marker is claimed BEFORE the emit, so an emit that
      // throws (or a pod that dies mid-emit) used to leave the marker standing
      // for its full TTL — the runner's retry then got a 204 and NO event was
      // ever emitted. That is exactly the loss the fail-open-to-emit comment
      // above claims to prevent, arriving by the other door. Releasing the
      // marker makes the retry effective; a failed release is survivable
      // (worst case a duplicate emit, which every consumer is idempotent to)
      // and must not mask the original error.
      await this.redis.del(markerKey).catch((delErr: unknown) => {
        this.log.error(`terminal emit failed AND emit-once marker release failed — retries will be suppressed until TTL: flowRunId=${flowRunId} status=${body.status}: ${delErr instanceof Error ? delErr.message : String(delErr)}`);
      });
      throw err;
    }
  }
}
