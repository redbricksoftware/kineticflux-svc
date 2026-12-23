import { TerminalStatusString } from '@kineticflux/shared-dto';

/**
 * Canonical mapping from a terminal FlowRun status to the KFEventEmitterV2
 * event name in-process consumers subscribe to. Single source of truth so the
 * runner-terminal bridge, the agent runtime, and the offline-sweep all emit the
 * SAME event for a given outcome — a FAILED run must fire `run.failed`, never
 * `run.completed` (which would mislead consumers that branch on success vs
 * failure: notifications, retry policy, audit). Previously this lived as a
 * private function in internalRunTerminal.controller.ts; the agent paths
 * hardcoded `run.completed` for every terminal, including failures.
 */
export function mapStatusToEventName(status: TerminalStatusString): 'run.failed' | 'run.completed' | 'run.timed_out' | 'run.cancelled' {
  switch (status) {
    case 'FAILED':
      return 'run.failed';
    case 'SUCCEEDED':
      return 'run.completed';
    case 'TIMED_OUT':
      return 'run.timed_out';
    case 'CANCELLED':
      return 'run.cancelled';
  }
}
