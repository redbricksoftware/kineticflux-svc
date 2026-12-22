import { createHash } from 'node:crypto';
import { Body, ConflictException, Controller, ForbiddenException, Headers, Inject, Logger, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import type { ConversationAppendResponseDTO } from '@kineticflux/shared-dto/conversations/internal-conversation.dto';
import { ConversationAppendRequestDTO, ConversationSummaryRequestDTO, ConversationWindowRequestDTO } from '@kineticflux/shared-dto/conversations/internal-conversation.dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { ConversationService } from '../services/conversation.service.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

/**
 * How long a completed append's response is remembered for replay.
 *
 * Long enough to cover any retry a runner will still be making (its own backoff
 * ceiling is far below this), short enough that the marker space stays bounded.
 */
const APPEND_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a CLAIMED-but-unfinished append blocks a duplicate.
 *
 * Deliberately short and separate from the result TTL. The claim is written
 * before the work and replaced by the result after it, so a pod that dies
 * mid-append leaves only a claim — and a claim that outlived the process must
 * expire quickly or the append is lost until the 24h TTL. A minute is far longer
 * than the transaction takes and far shorter than the retry matters.
 */
const APPEND_CLAIM_TTL_MS = 60 * 1000;

/** Marker value while the first attempt is still running. */
const APPEND_IN_FLIGHT = '__in_flight__';

/**
 * Internal-only endpoints for runner → svc conversation memory access.
 *
 * Mounted at /internal/conversations (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * SECURITY: organizationId is NEVER taken from the request body.
 * It is resolved server-side from the FlowRun row via the mandatory `flowRunId`
 * on EVERY route, and the caller-supplied ids are validated against that run:
 *   - append  → FlowRun.organizationId (via flowRunId)
 *   - window  → FlowRun.organizationId (via flowRunId); rejects if body.flowId ≠ run.flowId
 *   - summary → FlowRun.organizationId (via flowRunId); rejects if the conversation's org ≠ run's org
 *
 * SVC-ARCH-002 / SVC-SEC-003 (run-binding now MANDATORY): the window and summary
 * routes previously derived the org purely from the caller-supplied flowId/
 * conversationId whenever the optional X-KF-Run-Id header was absent (and the
 * worker never sent it) — so any holder of SVC_INTERNAL_TOKEN (every cloud worker)
 * could read/tamper any org's conversation memory. Fixed by adding a required
 * flowRunId to ConversationWindowRequestDTO/ConversationSummaryRequestDTO
 * (shared-dto) and always binding the org to that run row here. There is no
 * header-optional fallback and no caller-supplied-id-derived org path.
 */
@ApiTags('conversations-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/conversations')
// Own auth (controller-scoped guard) — exempt from the global auth pipeline.
@Public()
export class ConversationInternalController {
  private readonly logger = new Logger(ConversationInternalController.name);

  constructor(
    private readonly conversations: ConversationService,
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
    // RES-SVC-12r: primary fallback for a replica miss on the bootstrap lookup.
    @InjectRepository(FlowRun) private readonly runsPrimary: Repository<FlowRun>,
    @InjectRepository(Conversation, 'read') private readonly convoRead: Repository<Conversation>,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  // ── Private org-resolution helpers ──────────────────────────────────────────

  private async orgFromRun(flowRunId: string): Promise<{ organizationId: string; flowId: string }> {
    // Cross-org by design: this is the bootstrap lookup that DISCOVERS the
    // run's org from flowRunId (see class doc above). The `@cross-org:`
    // marker opts this query out of the dev/CI MissingOrgFilterGuard — mirrors
    // the identical bootstrap pattern in orgVault.resolveSecretsForRun and
    // connectorInstanceInternal.resolveCredentialsEnvelopeForRun. Without it,
    // the guard throws in dev/staging and every conversation window/append/
    // summary call 500s.
    const run = await findWithReplicaFallback('conversation_run', this.runsRead, this.runsPrimary, (repo) =>
      repo.findOne({
        where: { flowRunId },
        select: { flowRunId: true, organizationId: true, flowId: true },
        comment: '@cross-org: bootstrap lookup of org from runId (conversation-internal orgFromRun)',
      }),
    );
    if (!run) throw new NotFoundException('run_not_found');
    return { organizationId: run.organizationId, flowId: run.flowId };
  }

  private async orgFromConversation(conversationId: string): Promise<string> {
    // Cross-org by design: same bootstrap shape as orgFromRun above — the org
    // is not yet known when this runs (summary() cross-checks it against
    // orgFromRun's result immediately after). `conversations` is not currently
    // in the guard's TENANT_SCOPED_TABLES list, so this marker is inert today,
    // but it documents the same by-design cross-org lookup and keeps this call
    // site correct if that list is ever extended to cover it.
    const convo = await this.convoRead.findOne({
      where: { conversationId },
      select: { conversationId: true, organizationId: true },
      comment: '@cross-org: bootstrap lookup of org from conversationId (conversation-internal orgFromConversation)',
    });
    if (!convo) throw new NotFoundException('conversation_not_found');
    return convo.organizationId;
  }

  // ── Endpoints ────────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Load conversation window (runner only)',
    description:
      'Returns the recent message window and rolling summary for a (flowId, sessionId) conversation. ' +
      'With afterSeq it returns the oldest n messages after that seq instead, in ascending order. ' +
      'organizationId is resolved server-side from the FlowRun row (via the mandatory flowRunId) — ' +
      'never trusted from the body. The supplied flowId is validated against that run; a mismatch is rejected.',
  })
  @Post('window')
  async window(@Body() body: ConversationWindowRequestDTO) {
    // Mandatory run-binding (SVC-ARCH-002/SEC-003): resolve the org from the run
    // row and assert the supplied flowId belongs to it, so a worker executing
    // org A's run cannot read org B's window by supplying org B's flowId.
    const run = await this.orgFromRun(body.flowRunId);
    if (run.flowId !== body.flowId) {
      this.logger.error(`conversation/window: flowId mismatch for run ${body.flowRunId} — supplied ${body.flowId}, run owns ${run.flowId}`);
      throw new ForbiddenException('flow_mismatch');
    }

    return this.conversations.loadWindow({
      organizationId: run.organizationId,
      sessionId: body.sessionId,
      flowId: body.flowId,
      n: body.n,
      order: body.order,
      ...(body.afterSeq !== undefined ? { afterSeq: body.afterSeq } : {}),
    });
  }

  @ApiOperation({
    summary: 'Append messages to a conversation (runner only)',
    description: 'Upserts the conversation row and appends the supplied messages in a single transaction. ' + 'organizationId is resolved server-side from the FlowRun row — never trusted from the body.',
  })
  @Post('append')
  async append(@Body() body: ConversationAppendRequestDTO, @Headers('idempotency-key') idempotencyKey?: string): Promise<ConversationAppendResponseDTO> {
    const { organizationId } = await this.orgFromRun(body.flowRunId);

    // No key supplied ⇒ exactly the previous behaviour. The runner opts in.
    if (!idempotencyKey) return this.conversations.append({ organizationId, ...body });

    // Scoped by flowRunId (already org-bound above) so one caller's key can
    // never collide with another's, and HASHED so arbitrary client text never
    // shapes the Redis key space.
    const markerKey = `kf:conv-append:${body.flowRunId}:${createHash('sha256').update(idempotencyKey).digest('hex')}`;

    let claimed: string | null;
    try {
      claimed = await this.redis.set(markerKey, APPEND_IN_FLIGHT, 'PX', APPEND_CLAIM_TTL_MS, 'NX');
    } catch (err) {
      // FAIL-OPEN-TO-APPEND, matching the terminal endpoint's posture: Redis is
      // unavailable, so we cannot tell a duplicate from a first attempt. A
      // duplicated turn is bad; a LOST turn is worse — the runner has no other
      // path to persist it and the conversation silently forgets what happened.
      this.logger.warn(`conversation/append: idempotency marker unavailable (Redis error) — appending anyway: ${err instanceof Error ? err.message : String(err)}`);
      return this.conversations.append({ organizationId, ...body });
    }

    if (!claimed) {
      const recorded = await this.redis.get(markerKey).catch(() => null);
      if (recorded !== null && recorded !== APPEND_IN_FLIGHT) {
        // True idempotent replay: hand back the ORIGINAL response, so a retry is
        // indistinguishable from the call whose reply was lost in transit.
        KFMetrics.conversationAppendDeduped.add(1, { outcome: 'replayed' });
        this.logger.log(`conversation/append: duplicate Idempotency-Key for run ${body.flowRunId} — replaying the recorded response`);
        return JSON.parse(recorded) as ConversationAppendResponseDTO;
      }
      // Claimed but no result yet: the first attempt is still in flight (or its
      // pod died within the claim TTL). 409 is honest — it says "your earlier
      // identical call is still running", which is retryable, rather than
      // fabricating an appendedSeqs we do not have.
      KFMetrics.conversationAppendDeduped.add(1, { outcome: 'in_flight' });
      throw Object.assign(new ConflictException('append_in_flight'), { retryAfterSeconds: 1 });
    }

    let result: ConversationAppendResponseDTO;
    try {
      result = await this.conversations.append({ organizationId, ...body });
    } catch (err) {
      // Release the claim so the retry is EFFECTIVE. Without this a transient
      // failure would suppress every retry for the claim TTL — the same
      // marker-outlives-the-work trap RES-SVC-12 fixed on the terminal endpoint.
      await this.redis.del(markerKey).catch((delErr: unknown) => {
        this.logger.error(`conversation/append: failed to release the idempotency claim after an append error — retries suppressed until TTL: ${delErr instanceof Error ? delErr.message : String(delErr)}`);
      });
      throw err;
    }

    // Record the result for replay. Best-effort: losing this only costs a
    // future retry its replay, and the append itself already committed.
    await this.redis.set(markerKey, JSON.stringify(result), 'PX', APPEND_IDEMPOTENCY_TTL_MS).catch((err: unknown) => {
      this.logger.warn(`conversation/append: failed to record the idempotent response — a retry will re-append: ${err instanceof Error ? err.message : String(err)}`);
    });
    return result;
  }

  @ApiOperation({
    summary: 'Persist a rolling summary (runner only)',
    description:
      'Updates the conversation summary and high-water-mark seq. ' +
      'organizationId is resolved server-side from the FlowRun row (via the mandatory flowRunId) — ' +
      "never trusted from the body. The conversation is validated to belong to that run's org; a mismatch is rejected.",
  })
  @Post('summary')
  async summary(@Body() body: ConversationSummaryRequestDTO) {
    // Mandatory run-binding (SVC-ARCH-002/SEC-003): resolve the org from the run
    // row and assert the conversation belongs to it, so a worker executing org A's
    // run cannot overwrite org B's summary by supplying org B's conversationId.
    const run = await this.orgFromRun(body.flowRunId);
    const convoOrg = await this.orgFromConversation(body.conversationId);
    if (run.organizationId !== convoOrg) {
      this.logger.error(`conversation/summary: org mismatch for run ${body.flowRunId} — conversation belongs to ${convoOrg}, run to ${run.organizationId}`);
      throw new ForbiddenException('org_mismatch');
    }

    await this.conversations.saveSummary({ organizationId: run.organizationId, ...body });
    return { ok: true };
  }
}
