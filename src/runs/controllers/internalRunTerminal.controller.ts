import { Body, Controller, HttpCode, Logger, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, PostRunTerminalDTO, RunTerminalEventPayload, TerminalStatusString } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';

/**
 * Internal endpoint posted by the runner-worker after writing a terminal
 * FlowRun.status to the DB. Fires the matching KFEventEmitterV2 event so
 * in-process consumers (`runStatus.consumer.ts`, `templateTestRun.service.ts`)
 * run.
 *
 * Auth: InternalRunnerGuard (SVC_INTERNAL_TOKEN bearer).
 * Spec: meta/docs/superpowers/specs/2026-05-10-runner-terminal-events-bridge-design.md
 */
@ApiTags('internal')
@ApiBearerAuth()
@Controller('internal/runs')
@UseGuards(InternalRunnerGuard)
export class InternalRunTerminalController {
  private readonly log = new Logger(InternalRunTerminalController.name);

  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
    private readonly events: KFEventEmitterV2,
  ) {}

  @Post(':flowRunId/terminal')
  @HttpCode(204)
  @ApiOperation({ summary: 'Runner posts a terminal status; svc emits the event.' })
  async postTerminal(@Param('flowRunId', new ParseUUIDPipe()) flowRunId: string, @Body() body: PostRunTerminalDTO): Promise<void> {
    // SECURITY (audit 2026-05-21 svc-Vuln-3): resolve flowId and flowName from
    // the joined Flow row, not from the request body. A compromised runner /
    // leaked SVC_INTERNAL_TOKEN must not be able to ship attacker-controlled
    // flowName values (e.g. `<script>alert(1)</script>`) into the event
    // payload, which downstream consumers may render. Same DB-row-of-truth
    // pattern that artifacts H2 uses (run-artifacts-internal.controller.ts).
    const row = await this.runsRead.findOne({
      where: { flowRunId, organizationId: body.organizationId },
      relations: { flow: true },
    });
    if (!row) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    const eventName = mapStatusToEventName(body.status);
    const payload: RunTerminalEventPayload = {
      organizationId: row.organizationId,
      flowId: row.flowId,
      flowName: row.flow?.name ?? null,
      flowRunId,
      errorType: body.errorType ?? null,
      errorMessage: body.errorMessage ?? null,
    };

    this.log.log(`terminal POST: flowRunId=${flowRunId} status=${body.status} → emit ${eventName}`);
    await this.events.sendMessage(eventName, payload);
  }
}

function mapStatusToEventName(status: TerminalStatusString): string {
  switch (status) {
    case 'FAILED':
      return 'run.failed';
    case 'SUCCEEDED':
      return 'run.completed';
    case 'TIMED_OUT':
      return 'run.timedOut';
    case 'CANCELLED':
      return 'run.cancelled';
  }
}
