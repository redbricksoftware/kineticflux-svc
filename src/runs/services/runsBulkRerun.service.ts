import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { FlowRun, FlowRunKindENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { In, Repository } from 'typeorm';
import type { BulkRerunResponseDTO } from '../dto/bulkRerun.dto.js';
import { PostCommitEnqueueError } from '../exceptions/postCommitEnqueue.exception.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { debitOrgRunRateLimit } from '../guards/org-run-rate-limit.util.js';

const TERMINAL_STATUSES = [RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED];

/** The code of the refusal, as a single run would have answered it. */
function codeOf(err: unknown): string | undefined {
  const body: unknown = err instanceof HttpException ? err.getResponse() : err;
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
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
        flowId: true,
        inputs: true,
        status: true,
        kind: true,
        rootFlowRunId: true,
        timeoutSeconds: true,
        priorityTier: true,
        autoRetry: true,
        maxRetries: true,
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
      if (!TERMINAL_STATUSES.includes(run.status)) {
        rejected.push({ flowRunId: run.flowRunId, reason: `cannot rerun status=${run.status}`, code: 'RUN_NOT_TERMINAL' });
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
        const inputs = await this.payloadOffload.rehydrate(organizationId, run.inputs);
        const newRun = await this.enqueue.enqueue({
          organizationId,
          flowId: run.flowId,
          actorUserId,
          inputs,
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
        else rejected.push({ flowRunId: run.flowRunId, reason: (err as Error).message, code: codeOf(err) });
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
    await debitOrgRunRateLimit(this.redis, organizationId, uniqueFlowRunIds.length, this.log);

    return this.processBulkRerun(organizationId, uniqueFlowRunIds, actorUserId);
  }

  async rerunFailed(organizationId: string, flowId: string, since: Date, until: Date, actorUserId?: string): Promise<BulkRerunResponseDTO> {
    // SECURITY (SVC-SEC-208 fix round 2): the resolution query below is a real
    // DB read (org+flow+status+window scan) — it is NOT free. Before this
    // floor, a call whose window matched ZERO rows debited weight=0 (a no-op
    // — see debitOrgRunRateLimit), so an attacker could replay the query at
    // the coarse global IP-throttle rate (300/min) with NO cost to the org
    // bucket, defeating the very floor this bucket exists to enforce. Debit a
    // FLOOR of 1 token BEFORE running the query so every call costs at least
    // 1 and a 429 here means the query never runs at all. After resolution,
    // debit the REMAINDER (N-1, not N) so a successful N-row call still costs
    // exactly N total (1 + (N-1) = N), not N+1.
    await debitOrgRunRateLimit(this.redis, organizationId, 1, this.log);

    const runs = await this.runsReadRepo
      .createQueryBuilder('r')
      .where('r.organizationId = :organizationId', { organizationId })
      .andWhere('r.flowId = :flowId', { flowId })
      .andWhere('r.status IN (:...statuses)', { statuses: TERMINAL_STATUSES })
      .andWhere('r.enqueuedAt >= :since', { since })
      .andWhere('r.enqueuedAt <= :until', { until })
      .select(['r.flowRunId', 'r.flowId', 'r.inputs', 'r.status'])
      .take(500)
      .getMany();

    const ids = runs.map((r) => r.flowRunId);
    await debitOrgRunRateLimit(this.redis, organizationId, Math.max(0, ids.length - 1), this.log);

    return this.processBulkRerun(organizationId, ids, actorUserId);
  }
}
