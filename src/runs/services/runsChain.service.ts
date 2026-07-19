import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunChainEntryDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';

type ChainRow = Pick<FlowRun, 'flowRunId' | 'status' | 'enqueuedAt' | 'finishedAt' | 'triggeredBy'>;

function toEntry(run: ChainRow): RunChainEntryDTO {
  return {
    flowRunId: run.flowRunId,
    status: run.status,
    enqueuedAt: run.enqueuedAt,
    finishedAt: run.finishedAt,
    triggeredBy: run.triggeredBy,
  };
}

/** Spec 2026-07-18-rerun-ux D4: surfaces the full rerun chain a run belongs to. */
@Injectable()
export class RunsChainService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
  ) {}

  async getChain(organizationId: string, flowRunId: string): Promise<RunChainEntryDTO[]> {
    const self = await this.runsReadRepo.findOne({
      where: { flowRunId, organizationId },
      select: { flowRunId: true, rootFlowRunId: true, parentFlowRunId: true },
    });
    if (!self) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);

    // The original run in a chain never stamps rootFlowRunId on itself — only
    // its reruns point rootFlowRunId back at it — so resolving root this way
    // is stable regardless of which chain member was queried.
    const root = self.rootFlowRunId ?? self.flowRunId;
    const members = await this.runsReadRepo.find({
      where: [
        { organizationId, flowRunId: root },
        { organizationId, rootFlowRunId: root },
      ],
      select: { flowRunId: true, status: true, enqueuedAt: true, finishedAt: true, triggeredBy: true, parentFlowRunId: true, rootFlowRunId: true },
      // enqueuedAt ASC with a flowRunId ASC tiebreak: Postgres timestamptz has
      // microsecond resolution, so two rows enqueued within the same tick sort
      // nondeterministically on enqueuedAt alone. flowRunId is uuidv7
      // (time-ordered), so the tiebreak is semantically correct, not arbitrary.
      order: { enqueuedAt: 'ASC', flowRunId: 'ASC' },
    });

    // Legacy pre-rootFlowRunId rerun: no stamped root but a parent exists —
    // surface the one-hop pair (spec 2026-07-18-rerun-ux Rollout).
    if (members.length === 1 && self.parentFlowRunId) {
      const parent = await this.runsReadRepo.findOne({
        where: { flowRunId: self.parentFlowRunId, organizationId },
        select: { flowRunId: true, status: true, enqueuedAt: true, finishedAt: true, triggeredBy: true },
      });
      if (parent) return [parent, ...members].map(toEntry);
    }

    return members.map(toEntry);
  }
}
