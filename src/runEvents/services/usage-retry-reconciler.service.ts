import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Repository } from 'typeorm';
import { Queue } from 'bullmq';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service';
import { UsageRetryJobData } from '../processors/usage-retry.processor';

/**
 * Boot-time reconciler: finds FlowRunVertexResult rows with costMicros > 0
 * and usageEventId IS NULL within the last 24 hours and re-enqueues them for
 * retry. These are rows whose initial token-svc POST failed (e.g., token-svc
 * was temporarily down) and whose retry was never enqueued (pod crashed, etc.).
 *
 * Spec: meta/docs/superpowers/specs/2026-05-24-metering-and-usage-alerts-design.md §4.6
 */
@Injectable()
export class UsageRetryReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(UsageRetryReconciler.name);

  constructor(
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly readRepo: Repository<FlowRunVertexResult>,
    @InjectQueue('usage-retry') private readonly usageRetryQueue: Queue,
    private readonly tokenSvc: TokenSvcClientService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.reconcile();
    } catch (err) {
      // Non-fatal: log and continue. The next pod restart will retry.
      this.logger.warn(`UsageRetryReconciler boot scan failed: ${(err as Error).message}`);
    }
  }

  private async reconcile(): Promise<void> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // Cross-org by design: the reconciler sweeps all orgs to find orphaned rows.
    const orphans = await this.readRepo.find({
      where: {
        usageEventId: IsNull(),
        createdAt: MoreThan(cutoff),
      },
      select: {
        flowRunId: true,
        vertexId: true,
        organizationId: true,
        costMicros: true,
        eventSeq: true,
        modelSlug: true,
        providerSlug: true,
        inputTokens: true,
        outputTokens: true,
        cacheCreationTokens: true,
        cacheReadTokens: true,
        usageOccurredAt: true,
      },
    });

    // Filter in-memory: rows with costMicros > 0 are LLM-usage rows needing retry.
    const llmOrphans = orphans.filter((r) => BigInt(r.costMicros ?? '0') > 0n);

    if (llmOrphans.length === 0) return;

    this.logger.log(`UsageRetryReconciler found ${llmOrphans.length} orphaned LLM usage rows; enqueuing retries`);

    for (const row of llmOrphans) {
      try {
        const body = {
          orgId: row.organizationId,
          name: `flow-run:${row.vertexId}`,
          occurredAt: row.usageOccurredAt?.toISOString() ?? new Date().toISOString(),
          llm: row.providerSlug ?? '',
          model: row.modelSlug ?? '',
          inputTokens: String(row.inputTokens ?? 0),
          outputTokens: String(row.outputTokens ?? 0),
          cacheWriteTokens: String(row.cacheCreationTokens ?? 0),
          cacheReadTokens: String(row.cacheReadTokens ?? 0),
          idempotencyKey: `${row.flowRunId}:${row.vertexId}:${String(row.eventSeq)}`,
          metadata: { flowRunId: row.flowRunId, vertexId: row.vertexId },
        };
        const jobData: UsageRetryJobData = {
          type: 'llm',
          body: body as Record<string, unknown>,
          orgId: row.organizationId,
          flowRunId: row.flowRunId,
          vertexId: row.vertexId,
          eventSeq: Number(row.eventSeq),
        };
        await this.usageRetryQueue.add('usage-retry', jobData, {
          delay: 5_000,
          attempts: 3,
          backoff: { type: 'exponential', delay: 30_000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        });
      } catch (err) {
        this.logger.warn(`Failed to enqueue reconciler retry for flowRunId=${row.flowRunId} vertexId=${row.vertexId}: ${(err as Error).message}`);
      }
    }
  }
}
