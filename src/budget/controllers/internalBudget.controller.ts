import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { BudgetVerdictDTO } from '@kineticflux/shared-dto';
import { FlowRun } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { BudgetGate } from '../services/budgetGate.service.js';

const ALLOW: BudgetVerdictDTO = {
  configured: false,
  canProceed: true,
  warningTriggered: false,
  blockedBy: null,
  currency: 'USD',
  estimatedCostCents: '0',
  remaining: { day: null, week: null, month: null, year: '0' },
  // TOKSVC-ARCH-005: BudgetVerdictDTO.cap is now required (always present on
  // the real token-svc verdict, all-null for an unconfigured org).
  cap: { day: null, week: null, month: null, year: null },
};

@ApiTags('budget-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
@Controller('internal/runs')
@Public()
export class InternalBudgetController {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly flowRunRead: Repository<FlowRun>,
    private readonly gate: BudgetGate,
  ) {}

  @Get(':flowRunId/budget-check')
  @ApiOperation({ summary: 'Balance-only budget verdict for a run (runner worker only)' })
  async budgetCheck(@Param('flowRunId', ParseUUIDPipe) flowRunId: string): Promise<BudgetVerdictDTO> {
    const run = await this.flowRunRead.findOne({
      where: { flowRunId },
      comment: '@cross-org: bootstrap lookup of org from runId (budget-check)',
    });
    if (!run) throw new NotFoundException('flow run not found');
    return (await this.gate.verdict(run.organizationId)) ?? ALLOW;
  }
}
