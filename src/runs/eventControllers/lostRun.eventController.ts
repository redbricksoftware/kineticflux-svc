import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PLATFORM_INCIDENT_RUN_ERROR } from '../platformIncidentError.util.js';
import type { RunEndedEventPayload } from '../runTerminalEvent.js';
import { RunsReconcilerService } from '../services/runsReconciler.service.js';

type RunFailed = Pick<RunEndedEventPayload, 'organizationId' | 'flowRunId' | 'errorType'>;

/**
 * A run that the reaper ended has steps that nobody will report any more. Without this
 * the run view shows them as running until svc is started the next time.
 */
@Injectable()
export class LostRunEventController {
  private readonly log = new Logger(LostRunEventController.name);

  constructor(private readonly reconciler: RunsReconcilerService) {}

  @OnEvent('run.failed')
  onRunFailed(payload: RunFailed): void {
    if (payload?.errorType !== PLATFORM_INCIDENT_RUN_ERROR.WORKER_LOST) return;
    this.reconciler.cancelOpenVertexRows(payload.organizationId, payload.flowRunId).catch((err: unknown) => {
      this.log.warn(`open steps of run ${payload.flowRunId} could not be closed; the sweep at the next boot does it: ${(err as Error).message}`);
    });
  }
}
