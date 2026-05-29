import { Body, Controller, HttpCode, Logger, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, PostRunTerminalDTO, RunTerminalEventPayload } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { mapStatusToEventName } from '../runStatusEvent.util.js';
import { Public } from '../../auth/decorators/public.decorator.js';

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
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class InternalRunTerminalController {
  private readonly log = new Logger(InternalRunTerminalController.name);

  constructor(
    // SECURITY/CORRECTNESS (audit M10): read from the PRIMARY writer, not the
    // 'read' replica. The runner has just written the terminal FlowRun row and
    // immediately POSTs here; a lagging replica may not yet see that write,
    // which would 404 and silently drop the terminal event. Same
    // read-modify-write-on-replica anti-pattern as C1.
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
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
    const row = await this.runsRepo.findOne({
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
