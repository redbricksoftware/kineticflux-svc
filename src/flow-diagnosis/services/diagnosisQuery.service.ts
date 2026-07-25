import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, RunDiagnosisResponseDTO } from '@kineticflux/shared-dto';

const LIST_LIMIT_DEFAULT = 10;
const LIST_LIMIT_MIN = 1;
const LIST_LIMIT_MAX = 50;

/** Clamp (not reject) — an out-of-range or malformed limit is silently corrected
 *  into range rather than 400ing. Undefined/non-finite falls back to the default. */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || limit === null || !Number.isFinite(limit)) return LIST_LIMIT_DEFAULT;
  return Math.min(LIST_LIMIT_MAX, Math.max(LIST_LIMIT_MIN, Math.trunc(limit)));
}

/**
 * AUTODIAG task 5 — read-side queries backing the two diagnosis REST
 * endpoints. Both 'read'-replica repos; every query is org-scoped (the dev/CI
 * missing-org-filter guard throws otherwise).
 */
@Injectable()
export class DiagnosisQueryService {
  constructor(
    @InjectRepository(FlowDiagnosis, 'read') private readonly diagRead: Repository<FlowDiagnosis>,
    @InjectRepository(FlowRun, 'read') private readonly runRead: Repository<FlowRun>,
  ) {}

  /**
   * Precedence (spec): the run's OWN diagnosis row of ANY status wins if one
   * exists. Otherwise falls back to the owning flow's most recent COMPLETED
   * diagnosis (relation: LATEST_FOR_FLOW) so the canvas banner/run detail can
   * still show useful context for a run that never triggered its own
   * diagnosis. 404s when neither exists.
   *
   * Org isolation: every lookup here is organizationId-scoped, so a
   * flowRunId belonging to a different org simply misses at every step —
   * this resolves as a plain 404 (NotFound), never a Forbidden, without ever
   * having to special-case "found but wrong org".
   */
  async getForRun(organizationId: string, flowRunId: string): Promise<RunDiagnosisResponseDTO> {
    const own = await this.diagRead.findOne({
      where: { organizationId, flowRunId },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (own) return { relation: 'OWN', diagnosis: own };

    // No own row — need the run's flowId to look up the flow-latest fallback.
    // This lookup is ALSO what makes a foreign-org flowRunId 404 here: it
    // never resolves a flowId to fall back with.
    const run = await this.runRead.findOne({ where: { flowRunId, organizationId }, select: { flowId: true } });
    if (!run) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);

    const latestForFlow = await this.diagRead.findOne({
      where: { organizationId, flowId: run.flowId, status: FlowDiagnosisStatusENUM.COMPLETED },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (!latestForFlow) throw new NotFoundException(`No diagnosis found for run ${flowRunId} or its flow`);
    return { relation: 'LATEST_FOR_FLOW', diagnosis: latestForFlow };
  }

  /** Recent diagnoses for a flow, newest first, any status. limit clamps to 1-50 (default 10). */
  async listForFlow(organizationId: string, flowId: string, limit: number | undefined): Promise<FlowDiagnosis[]> {
    return this.diagRead.find({
      where: { organizationId, flowId },
      order: { standardFields: { createdDate: 'DESC' } },
      take: clampLimit(limit),
    });
  }
}
