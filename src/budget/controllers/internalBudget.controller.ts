import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import { BillingModeENUM } from '@kineticflux/shared-dto/enums/billingMode.enum';
import { FlowRun } from '@kineticflux/shared-dto';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { BudgetGate } from '../services/budgetGate.service.js';

/**
 * FLUX-UX-1 C2: the fail-open verdict substituted when token-svc cannot be
 * reached. `configured:false` + `canProceed:true` is the same "nothing to
 * enforce, proceed" shape an unconfigured org produces, so the runner cannot
 * tell an outage from an org with no credit policy — deliberately, since both
 * mean "do not block this run". Zeroed balances rather than invented ones: a
 * degraded check must not look like a healthy org with credits to spend.
 */
const ALLOW: CreditVerdictDTO = {
  configured: false,
  canProceed: true,
  blockedBy: null,
  boundWindow: null,
  billingMode: BillingModeENUM.PREPAID,
  allotmentCredits: '0',
  grantedCredits: '0',
  spentCredits: '0',
  remainingCredits: '0',
  overageCapCredits: null,
  effectiveLimitCredits: '0',
};

@ApiTags('budget-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/runs')
@Public()
export class InternalBudgetController {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly flowRunRead: Repository<FlowRun>,
    // RES-SVC-12r: consulted only when the replica misses — the runner writes
    // the run and calls here immediately, and a lag-induced 404 is permanent.
    @InjectRepository(FlowRun) private readonly flowRunPrimary: Repository<FlowRun>,
    private readonly gate: BudgetGate,
  ) {}

  /**
   * FLUX-UX-1 C2: sourced from the CREDIT verdict, not the retiring cents one.
   * `canProceed` keeps its meaning and is the only field the runner reads
   * (`runner/src/worker/svcInternalClient.ts` narrows to `{ canProceed }`), so
   * the re-denomination is invisible on the wire to every current consumer.
   */
  @Get(':flowRunId/budget-check')
  @ApiOperation({ summary: 'Balance-only credit verdict for a run (runner worker only)' })
  async budgetCheck(@Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<CreditVerdictDTO> {
    const run = await findWithReplicaFallback('budget_check', this.flowRunRead, this.flowRunPrimary, (repo) =>
      repo.findOne({
        where: { flowRunId },
        comment: '@cross-org: bootstrap lookup of org from runId (budget-check)',
      }),
    );
    if (!run) throw new NotFoundException('flow run not found');
    // MID-WORK → 'allow' (SVC-SEC-054 ruling #18). The runner worker only calls
    // this from inside a run that is already executing: the queue job was
    // claimed, vertices are building, and the compute is already being spent.
    // Denying here would not save that money — it would destroy in-flight work
    // and leave a half-executed run, which is why the ruling splits admission
    // from mid-work rather than failing closed everywhere.
    return (await this.gate.creditVerdict(run.organizationId, 'allow')) ?? ALLOW;
  }
}
