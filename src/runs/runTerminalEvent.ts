import type { RunTerminalEventPayload } from '@kineticflux/shared-dto';

/**
 * Payload of `run.completed`, `run.failed`, `run.timed_out` and `run.cancelled`.
 *
 * `runFinishedSent` says that the worker has put `run-finished` on the event stream
 * itself. Whoever ends a run in another way leaves it out, and
 * RunFinishedEventController then sends the event, so that open live views end.
 */
export interface RunEndedEventPayload extends RunTerminalEventPayload {
  runFinishedSent?: boolean;
}

/** `errorType`s with which the runner ends a run whose engine never came to its end, so without `run-finished`. */
const ENDED_WITHOUT_RUN_FINISHED: ReadonlySet<string> = new Set(['worker_lost', 'AgentExecutionMisroute', 'OrganizationNotFound']);

export function workerSentRunFinished(errorType: string | null | undefined): boolean {
  return !errorType || !ENDED_WITHOUT_RUN_FINISHED.has(errorType);
}
