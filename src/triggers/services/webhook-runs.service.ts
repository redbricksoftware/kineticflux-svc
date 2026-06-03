import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, WebhookRunStatusResponseDTO } from '@kineticflux/shared-dto';

export interface GetRunStatusArgs {
  flowRunId: string;
  organizationId: string;
  flowId: string;
  triggerId: string;
}

export interface ProjectionPathContext {
  flowId: string;
  triggerId: string;
}

/**
 * Curated FlowRun → WebhookRunStatusResponseDTO projection. Every output field
 * is named explicitly so that adding a new column to FlowRun does NOT silently
 * leak. Fields deliberately omitted (sensitive or internal):
 *   - flowSnapshot, inputs, vertexConfigHashes, seedOutputs
 *   - enqueueNonce, workerId, heartbeatAt
 *   - actorUserId, organizationId
 *   - attempt, maxRetries, autoRetry, timeoutSeconds
 *   - standardFields, parentFlowRunId, triggeredBy, priorityTier, kind, targetVertexId
 */
export function projectRun(run: FlowRun, path: ProjectionPathContext): WebhookRunStatusResponseDTO {
  const enqueuedAt = run.enqueuedAt.toISOString();
  const startedAt = run.startedAt ? run.startedAt.toISOString() : null;
  const finishedAt = run.finishedAt ? run.finishedAt.toISOString() : null;
  const durationMs = run.startedAt && run.finishedAt ? run.finishedAt.getTime() - run.startedAt.getTime() : null;
  return {
    flowRunId: run.flowRunId,
    flowId: run.flowId,
    // triggerId is non-null for any run that reaches this projection — the
    // triple-match where clause filters to rows where triggerId = args.triggerId.
    triggerId: run.triggerId as string,
    status: run.status,
    enqueuedAt,
    startedAt,
    finishedAt,
    durationMs,
    result: run.result,
    error: run.error,
    links: {
      self: `/webhooks/${path.flowId}/${path.triggerId}/runs/${run.flowRunId}`,
    },
  };
}

@Injectable()
export class WebhookRunsService {
  constructor(@InjectRepository(FlowRun, 'read') private readonly flowRuns: Repository<FlowRun>) {}

  async getRunStatus(args: GetRunStatusArgs): Promise<WebhookRunStatusResponseDTO> {
    // Triple-match where clause: every component of the tuple must match.
    // organizationId is present both for defense-in-depth and to satisfy the
    // dev-only MissingOrgFilterGuard on `flow_runs` (TENANT_SCOPED_TABLES).
    // `result` is select:false (H5); projectRun reads run.result, so addSelect
    // it. The triple-match predicate (org + flow + trigger) is unchanged.
    const run = await this.flowRuns
      .createQueryBuilder('run')
      .where('run.flowRunId = :flowRunId', { flowRunId: args.flowRunId })
      .andWhere('run.organizationId = :organizationId', { organizationId: args.organizationId })
      .andWhere('run.flowId = :flowId', { flowId: args.flowId })
      .andWhere('run.triggerId = :triggerId', { triggerId: args.triggerId })
      .addSelect('run.result')
      .getOne();
    if (!run) throw new NotFoundException({ error: 'not_found' });
    return projectRun(run, { flowId: args.flowId, triggerId: args.triggerId });
  }
}
