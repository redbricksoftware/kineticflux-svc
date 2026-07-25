import { Injectable, Logger } from '@nestjs/common';
import type { FlowDiagnosis } from '@kineticflux/shared-dto';

/**
 * AUTODIAG task 3: MINIMAL placeholder. Task 4 replaces the body with the real
 * diagnosis job (context build → prompt → LLM call → flux-credit billing →
 * status writeback). The eligibility consumer calls `run(created)`
 * fire-and-forget on a freshly-inserted PENDING row, so the signature is frozen
 * here (`async run(diagnosis): Promise<void>`) and only the body changes in
 * task 4. Debug-logs so a manual trace shows the hand-off firing.
 */
@Injectable()
export class DiagnosisJobService {
  private readonly log = new Logger(DiagnosisJobService.name);

  async run(diagnosis: FlowDiagnosis): Promise<void> {
    this.log.debug(
      `DiagnosisJobService.run placeholder for diagnosis ${diagnosis.diagnosisId} ` +
        `(flow ${diagnosis.flowId}, run ${diagnosis.flowRunId}); AUTODIAG task 4 implements the body`,
    );
  }
}
