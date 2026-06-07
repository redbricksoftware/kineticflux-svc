import { AssistMessageRoleENUM, AssistToolNameENUM } from '@kineticflux/shared-dto';
import type { AssistMessageBlock } from '@kineticflux/shared-dto';
import type { AssistMessage } from '../entities/assist-message.entity.js';

export interface AssistAutonomyCaps {
  maxSelfDrivenRuns: number;
  maxLoopWallClockMs: number;
}
export const DEFAULT_AUTONOMY_CAPS: AssistAutonomyCaps = { maxSelfDrivenRuns: 3, maxLoopWallClockMs: 120_000 };
/** Org-config override deferred (B1). Returns the resolved default for now. */
export function resolveAutonomyCaps(): AssistAutonomyCaps { return { ...DEFAULT_AUTONOMY_CAPS }; }

export interface SelfDrivenRunAssessment {
  /** test-mode run_flow calls since the last fresh USER text message (history + current turn). */
  count: number;
  /** ms elapsed since the earliest such run in history (0 if none). */
  elapsedMs: number;
}

function isTestRunFlowBlock(b: AssistMessageBlock): boolean {
  if (b.kind !== 'tool-call' || b.toolName !== AssistToolNameENUM.RUN_FLOW) return false;
  const mode = (b.args as { mode?: unknown } | undefined)?.mode;
  return mode === undefined || mode === 'test'; // run_flow defaults to test
}

function blockTimeMs(m: AssistMessage): number {
  return m.createdAt instanceof Date ? m.createdAt.getTime() : new Date(m.createdAt as unknown as string).getTime();
}

/**
 * Assess the current self-driven fix-loop: count test `run_flow` calls since the
 * most recent fresh USER text message (turn-chain scope — a confirmation
 * submission is a TOOL message and does NOT reset it) and the wall-clock elapsed
 * from the earliest such run. `currentBlocks` are this turn's not-yet-persisted
 * blocks (the in-flight run_flow is already pushed there before dispatch, so
 * `count` INCLUDES the attempt being gated). `nowMs` is injected for testability.
 */
export function assessSelfDrivenRuns(history: AssistMessage[], currentBlocks: AssistMessageBlock[], nowMs: number): SelfDrivenRunAssessment {
  let count = 0;
  let earliestMs: number | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === AssistMessageRoleENUM.USER) break; // fresh-instruction boundary
    if (m.role !== AssistMessageRoleENUM.ASSISTANT) continue;
    for (const b of m.blocks) {
      if (isTestRunFlowBlock(b)) {
        count++;
        const t = blockTimeMs(m);
        if (earliestMs === null || t < earliestMs) earliestMs = t;
      }
    }
  }
  for (const b of currentBlocks) if (isTestRunFlowBlock(b)) count++;
  return { count, elapsedMs: earliestMs === null ? 0 : Math.max(0, nowMs - earliestMs) };
}

/**
 * True when the loop must stop. `count` includes the in-flight attempt, so the
 * comparison is strict-greater: with maxSelfDrivenRuns=3 exactly 3 test runs
 * execute and the 4th is blocked.
 */
export function isOverAutonomyCap(a: SelfDrivenRunAssessment, caps: AssistAutonomyCaps): boolean {
  return a.count > caps.maxSelfDrivenRuns || a.elapsedMs > caps.maxLoopWallClockMs;
}
