import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { RunDiagnosisDTO } from '../dto/runDiagnosis.dto.js';
import { failingVerticesOf, signatureOfRun } from './runErrorSignature.js';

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
    private readonly vertexResults: FlowRunVertexResultService,
  ) {}

  /**
   * Precedence (spec): the run's OWN diagnosis row of ANY status wins if one
   * exists. Otherwise falls back to a COMPLETED diagnosis of the owning flow: the
   * most recent one of the same error, else the most recent one, which
   * `isSameError` tells apart (web-010-01; relation: LATEST_FOR_FLOW) so the canvas banner/run detail can
   * still show useful context for a run that never triggered its own
   * diagnosis. 404s when neither exists.
   *
   * Org isolation: every lookup here is organizationId-scoped, so a
   * flowRunId belonging to a different org simply misses at every step —
   * this resolves as a plain 404 (NotFound), never a Forbidden, without ever
   * having to special-case "found but wrong org".
   */
  async getForRun(organizationId: string, flowRunId: string): Promise<RunDiagnosisDTO> {
    const own = await this.diagRead.findOne({
      where: { organizationId, flowRunId },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    if (own) return { relation: 'OWN', diagnosis: own, isSameError: true };

    // No own row — need the run's flowId to look up the flow-latest fallback.
    // This lookup is ALSO what makes a foreign-org flowRunId 404 here: it
    // never resolves a flowId to fall back with.
    const run = await this.runRead.findOne({ where: { flowRunId, organizationId }, select: { flowId: true, status: true, error: true } });
    if (!run) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);

    const latestCompleted = (which: { errorSignature?: string }) =>
      this.diagRead.findOne({
        where: { organizationId, flowId: run.flowId, status: FlowDiagnosisStatusENUM.COMPLETED, ...which },
        order: { standardFields: { createdDate: 'DESC' } },
      });
    const errorSignature = await this.signatureOf(organizationId, flowRunId, run);
    const ofSameError = errorSignature && (await latestCompleted({ errorSignature }));
    if (ofSameError) return { relation: 'LATEST_FOR_FLOW', diagnosis: ofSameError, isSameError: true };

    const latestForFlow = await latestCompleted({});
    if (!latestForFlow) throw new NotFoundException(`No diagnosis found for run ${flowRunId} or its flow`);
    return { relation: 'LATEST_FOR_FLOW', diagnosis: latestForFlow, isSameError: false };
  }

  private async signatureOf(organizationId: string, flowRunId: string, { status, error }: Pick<FlowRun, 'status' | 'error'>): Promise<string | null> {
    if (status !== RunStatusENUM.FAILED && status !== RunStatusENUM.TIMED_OUT) return null;
    return signatureOfRun(error, failingVerticesOf(await this.vertexResults.findByRunId(organizationId, flowRunId)));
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
