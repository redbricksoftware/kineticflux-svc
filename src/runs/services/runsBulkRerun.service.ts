import { BadRequestException, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { FlowRun, FlowRunKindENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { isUUID } from 'class-validator';
import { In, Repository } from 'typeorm';
import type { BulkRerunResponseDTO } from '../dto/bulkRerun.dto.js';
import { PostCommitEnqueueError } from '../exceptions/postCommitEnqueue.exception.js';
import { failedRunsToRerun, type RunPosition, RunAlreadyRerunError, STATUSES_FOR_BULK_RERUN } from './rerunOnce.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { isCursorTime } from '../../shared/cursorTime.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { debitOrgRunRateLimit, debitOrgRunsUpTo, ORG_RUN_RATE_LIMIT_PER_MIN } from '../guards/org-run-rate-limit.util.js';

/** The code of the refusal, as a single run would have answered it. */
function codeOf(err: unknown): string | undefined {
  const body: unknown = err instanceof HttpException ? err.getResponse() : err;
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** One request starts no more, however many new runs a minute the installation allows. */
export const rerunsPerRequest = (perMinute: number): number => Math.min(perMinute, 500);

/** The last run that was looked at, and the end of the time window. */
const encodeNext = ({ at, flowRunId }: RunPosition, until: string): string => Buffer.from(JSON.stringify([at, flowRunId, until])).toString('base64url');

function decodeNext(text: string): RunPosition & { until: string } {
  try {
    const [at, flowRunId, until] = JSON.parse(Buffer.from(text, 'base64url').toString()) as unknown[];
    if (typeof at === 'string' && isCursorTime(at) && isUUID(flowRunId) && typeof until === 'string' && isCursorTime(until)) return { at, flowRunId: flowRunId as string, until };
  } catch {
    // Not one of ours.
  }
  throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'Invalid `after`.' });
}

@Injectable()
export class RunsBulkRerunService {
  private readonly log = new Logger(RunsBulkRerunService.name);

  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
    private readonly enqueue: RunsEnqueueService,
    private readonly payloadOffload: PayloadOffloadService,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * The sole enforcement point for both POST rerun-bulk and POST rerun-failed
   * (SVC-SEC-049/208): both routes end up here — direct rerun-bulk calls it
   * right after debiting `uniqueFlowRunIds.length`, and rerunFailed calls it
   * AFTER its own floor+remainder debit (see rerunFailed below) — so this
   * private method does the actual find/enqueue work WITHOUT debiting itself,
   * to avoid double-charging when rerunFailed already paid for its ids.
   */
  private async processBulkRerun(organizationId: string, uniqueFlowRunIds: string[], actorUserId?: string): Promise<BulkRerunResponseDTO> {
    const runs = await this.runsReadRepo.find({
      where: { flowRunId: In(uniqueFlowRunIds), organizationId },
      select: {
        flowRunId: true,
        organizationId: true,
        enqueueNonce: true,
        flowId: true,
        inputs: true,
        offloadedInputsKey: true,
        status: true,
        kind: true,
        rootFlowRunId: true,
        timeoutSeconds: true,
        priorityTier: true,
        autoRetry: true,
        maxRetries: true,
        sessionId: true,
        principalId: true,
      },
    });

    const foundIds = new Set(runs.map((r) => r.flowRunId));
    const accepted: string[] = [];
    const rejected: BulkRerunResponseDTO['rejected'] = [];

    for (const id of uniqueFlowRunIds) {
      if (!foundIds.has(id)) {
        rejected.push({ flowRunId: id, reason: 'not found in organization', code: 'NOT_FOUND' });
      }
    }

    for (const run of runs) {
      if (!STATUSES_FOR_BULK_RERUN.includes(run.status)) {
        rejected.push({ flowRunId: run.flowRunId, reason: `cannot rerun status=${run.status}`, code: run.status === RunStatusENUM.SUCCEEDED ? 'RUN_SUCCEEDED' : 'RUN_NOT_TERMINAL' });
        continue;
      }
      // Same FULL-only allowlist the single-run path enforces
      // (runsRerun.service.ts) and the same rule `rerunnable` is computed from
      // in runsQuery.service.ts. This path had NO kind check at all, so a
      // non-FULL run reaching it was re-enqueued via `enqueue()` — i.e. rerun
      // as a WHOLE-GRAPH run, discarding the targetVertexId that defined it.
      // Rejected per-run (not thrown) so one bad id cannot fail the batch.
      if (run.kind !== FlowRunKindENUM.FULL) {
        rejected.push({ flowRunId: run.flowRunId, reason: `cannot rerun kind=${run.kind}`, code: 'RUN_KIND_NOT_RERUNNABLE' });
        continue;
      }
      try {
        // SVC-BUG-015: rehydrate offloaded inputs (a `{ $ref, sizeBytes }` marker) before
        // re-enqueue so a callable flow's interface validation doesn't reject the marker.
        const inputs = (await this.payloadOffload.inputsOf(run)) ?? undefined;
        const newRun = await this.enqueue.enqueue({
          organizationId,
          flowId: run.flowId,
          actorUserId,
          inputs,
          replay: true,
          sessionId: run.sessionId,
          principalId: run.principalId,
          triggeredBy: RunTriggerENUM.MANUAL_RERUN,
          parentFlowRunId: run.flowRunId,
          rerunOnce: true,
          // rerun-ux D4: stamp/propagate the chain root + carry the original
          // run's knobs, same as the single-run rerun path (runsRerun.service.ts).
          rootFlowRunId: run.rootFlowRunId ?? run.flowRunId,
          timeoutSeconds: run.timeoutSeconds ?? undefined,
          priorityTier: run.priorityTier,
          autoRetry: run.autoRetry,
          maxRetries: run.maxRetries,
        });
        accepted.push(newRun.flowRunId);
      } catch (err) {
        // The run exists, and the reconciler puts it into the queue.
        if (err instanceof PostCommitEnqueueError) accepted.push(err.flowRunId);
        else rejected.push({ flowRunId: run.flowRunId, reason: (err as Error).message, code: codeOf(err), ...(err instanceof RunAlreadyRerunError && { rerunFlowRunId: err.rerunFlowRunId }) });
      }
    }

    this.log.log(`rerunBulk org=${organizationId} accepted=${accepted.length} rejected=${rejected.length}`);
    return { accepted, rejected };
  }

  async rerunBulk(organizationId: string, flowRunIds: string[], actorUserId?: string): Promise<BulkRerunResponseDTO> {
    // svc-32-F3: de-duplicate the caller-supplied ids before any processing so
    // a duplicate not-found id is only rejected once (not once per occurrence).
    // The In() find already de-dupes on the DB side (SQL IN de-dupes), but the
    // not-found loop iterated the raw array, producing duplicate rejected entries.
    const uniqueFlowRunIds = [...new Set(flowRunIds)];

    // SECURITY (SVC-SEC-049/208): debit BEFORE any DB/queue work, weighted by
    // the request size — a 100-id bulk call costs 100 tokens against the same
    // 60/min org bucket a single runFlow call costs 1 from. The direct route's
    // ids are caller-supplied and already known here, so a single upfront
    // debit is exact — unlike rerunFailed below, which doesn't know N until
    // its resolution query runs.
    // What does not fit into this minute is left for the caller to send again (D88).
    const taken = await debitOrgRunsUpTo(this.redis, organizationId, uniqueFlowRunIds.length, this.log);

    return { ...(await this.processBulkRerun(organizationId, uniqueFlowRunIds.slice(0, taken), actorUserId)), deferred: uniqueFlowRunIds.slice(taken) };
  }

  async rerunFailed(organizationId: string, flowId: string, since: Date, until: Date, actorUserId?: string, after?: string): Promise<BulkRerunResponseDTO> {
    const from = after === undefined ? undefined : decodeNext(after);
    // SECURITY (SVC-SEC-208 fix round 2): the resolution query below is a real
    // DB read (org+flow+status+window scan) — it is NOT free. Before this
    // floor, a call whose window matched ZERO rows debited weight=0 (a no-op
    // — see debitOrgRunRateLimit), so an attacker could replay the query at
    // the coarse global IP-throttle rate (300/min) with NO cost to the org
    // bucket, defeating the very floor this bucket exists to enforce. Debit a
    // FLOOR of 1 token BEFORE running the query so every call costs at least
    // 1 and a 429 here means the query never runs at all. It counts for the first run.
    await debitOrgRunRateLimit(this.redis, organizationId, 1, this.log);

    // The end of the first request stays: a rerun that fails meanwhile is not to be rerun again and again.
    const end = from?.until ?? until.toISOString();
    // So does its beginning: all that is left lies behind `after`. By now 24 hours ago is later, and would leave some out without a word.
    const most = rerunsPerRequest(ORG_RUN_RATE_LIMIT_PER_MIN);
    const found = await failedRunsToRerun(this.runsReadRepo, { organizationId, flowId, since: from?.at ?? since, until: end, limit: most + 1, after: from });
    const more = Math.min(found.length, most) - 1;
    const taken = found.slice(0, 1 + (more > 0 ? await this.upTo(organizationId, more) : 0));
    const next = taken.length < found.length ? encodeNext(taken[taken.length - 1], end) : null;

    const answer = await this.processBulkRerun(
      organizationId,
      taken.map((r) => r.flowRunId),
      actorUserId,
    );
    return { ...answer, next };
  }

  /** After the first one: that none more fits is no error then. */
  private async upTo(organizationId: string, most: number): Promise<number> {
    return debitOrgRunsUpTo(this.redis, organizationId, most, this.log).catch((err: unknown) => {
      if (err instanceof HttpException && err.getStatus() === 429) return 0;
      throw err;
    });
  }
}
