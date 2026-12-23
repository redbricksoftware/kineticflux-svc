import { AssistMessageRoleENUM, AssistToolNameENUM } from '@kineticflux/shared-dto';
import type { AssistMessageBlock } from '@kineticflux/shared-dto';
import type { AssistMessage } from '../entities/assist-message.entity.js';

export interface AssistAutonomyCaps {
  maxSelfDrivenRuns: number;
  maxLoopWallClockMs: number;
}
export const DEFAULT_AUTONOMY_CAPS: AssistAutonomyCaps = { maxSelfDrivenRuns: 3, maxLoopWallClockMs: 120_000 };

export interface AssistAutonomyOverrides {
  maxSelfDrivenRuns?: number | null;
  maxLoopWallClockMs?: number | null;
}

/** Resolve org overrides over the platform default, clamping each field to its safe bound. */
export function resolveAutonomyCaps(overrides?: AssistAutonomyOverrides): AssistAutonomyCaps {
  const runs = overrides?.maxSelfDrivenRuns;
  const ms = overrides?.maxLoopWallClockMs;
  return {
    maxSelfDrivenRuns: typeof runs === 'number' ? Math.min(10, Math.max(1, Math.trunc(runs))) : DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns,
    maxLoopWallClockMs: typeof ms === 'number' ? Math.min(300_000, Math.max(30_000, Math.trunc(ms))) : DEFAULT_AUTONOMY_CAPS.maxLoopWallClockMs,
  };
}

/**
 * True when an autonomous-fix session is active: a SUCCESSFUL begin_autonomous_fix
 * result (`{ started: true }`) exists in the current turn-chain (since the most
 * recent fresh USER text message). Confirmation/form submissions are TOOL-role
 * messages and do NOT reset the window, so the session survives the consent
 * suspend/resume and mid-loop secret prompts. A fresh USER message ends it.
 * Mirrors assessSelfDrivenRuns' window semantics exactly.
 */
export function isAutonomousFixConsentActive(history: AssistMessage[], currentBlocks: AssistMessageBlock[]): boolean {
  const windowBlocks: AssistMessageBlock[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === AssistMessageRoleENUM.USER) break; // fresh-instruction boundary
    if (m.role !== AssistMessageRoleENUM.ASSISTANT) continue; // TOOL/SYSTEM hold no tool-call/result blocks
    windowBlocks.push(...m.blocks);
  }
  windowBlocks.push(...currentBlocks);

  const consentCallIds = new Set<string>();
  for (const b of windowBlocks) {
    if (b.kind === 'tool-call' && b.toolName === AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX) {
      consentCallIds.add(b.callId);
    }
  }
  if (consentCallIds.size === 0) return false;

  for (const b of windowBlocks) {
    if (b.kind === 'tool-result' && consentCallIds.has(b.callId)) {
      const r = b.result as { started?: unknown; declined?: unknown } | null;
      if (r !== null && typeof r === 'object' && r.started === true && r.declined !== true) return true;
    }
  }
  return false;
}

/** A propose_flow_fix payload is safe to auto-apply only when every change is a set_field. */
export function isSafeAutoApplyFix(args: unknown): boolean {
  const changes = (args as { changes?: Array<{ kind?: unknown }> } | null)?.changes;
  return Array.isArray(changes) && changes.length > 0 && changes.every((c) => c?.kind === 'set_field');
}

export interface SelfDrivenRunAssessment {
  /** test-mode run_flow calls since the last fresh USER text message (history + current turn). */
  count: number;
  /** ms that the assistant has worked since the earliest such run in history (0 if none): not the time in which it waited for an answer. */
  elapsedMs: number;
}

function isTestRunFlowBlock(b: AssistMessageBlock): boolean {
  // SVC-SEC-171: count BOTH the flow-surface run_flow AND the org-surface run_flow_by_id.
  // The org by-id variant enqueues real executions and previously escaped this cap
  // entirely, letting a turn fire up to MAX_DISPATCH_LOOPS unconfirmed real runs. Both
  // tools default mode to 'test'; a 'prod' run is gated separately by the confirmation card.
  if (b.kind !== 'tool-call') return false;
  if (b.toolName !== AssistToolNameENUM.RUN_FLOW && b.toolName !== AssistToolNameENUM.RUN_FLOW_BY_ID) return false;
  const mode = (b.args as { mode?: unknown } | undefined)?.mode;
  return mode === undefined || mode === 'test'; // both default to test
}

/** When a question was put to the user: from then on the assistant only waits. Questions from before this was stored do not have it. */
type Question = AssistMessageBlock & { askedAt?: string };

/** How long the user took for the answers in this message. */
function waitedMs(answer: AssistMessage, history: AssistMessage[]): number {
  let ms = 0;
  for (const b of answer.blocks) {
    if (b.kind !== 'form-submission') continue;
    const asked = history.find((m) => m.blocks.some((q) => (q.kind === 'form-prompt' || q.kind === 'confirmation-required') && q.callId === b.callId));
    if (!asked) continue;
    const question = asked.blocks.find((q): q is Question => (q.kind === 'form-prompt' || q.kind === 'confirmation-required') && q.callId === b.callId);
    // Without the time of the question, the whole turn that asked it counts as waiting.
    ms += Math.max(0, blockTimeMs(answer) - (question?.askedAt ? Date.parse(question.askedAt) : blockTimeMs(asked)));
  }
  return ms;
}

function blockTimeMs(m: AssistMessage): number {
  return m.createdAt instanceof Date ? m.createdAt.getTime() : new Date(m.createdAt).getTime();
}

/**
 * Assess the current self-driven fix-loop: count test `run_flow` calls since the
 * most recent fresh USER text message (turn-chain scope — a confirmation
 * submission is a TOOL message and does NOT reset it) and the time it has
 * worked since the earliest such run. `currentBlocks` are this turn's not-yet-persisted
 * blocks (the in-flight run_flow is already pushed there before dispatch, so
 * `count` INCLUDES the attempt being gated). `nowMs` is injected for testability.
 */
export function assessSelfDrivenRuns(history: AssistMessage[], currentBlocks: AssistMessageBlock[], nowMs: number): SelfDrivenRunAssessment {
  let count = 0;
  let earliestMs: number | null = null;
  // Going back in time: the waiting so far seen, and that after the earliest run.
  let waited = 0;
  let waitedSince = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === AssistMessageRoleENUM.USER) break; // fresh-instruction boundary
    if (m.role === AssistMessageRoleENUM.TOOL) waited += waitedMs(m, history);
    if (m.role !== AssistMessageRoleENUM.ASSISTANT) continue;
    for (const b of m.blocks) {
      if (isTestRunFlowBlock(b)) {
        count++;
        const t = blockTimeMs(m);
        if (earliestMs === null || t < earliestMs) earliestMs = t;
        waitedSince = waited;
      }
    }
  }
  for (const b of currentBlocks) if (isTestRunFlowBlock(b)) count++;
  return { count, elapsedMs: earliestMs === null ? 0 : Math.max(0, nowMs - earliestMs - waitedSince) };
}

/**
 * True when the loop must stop. `count` includes the in-flight attempt, so the
 * comparison is strict-greater: with maxSelfDrivenRuns=3 exactly 3 test runs
 * execute and the 4th is blocked.
 */
export function isOverAutonomyCap(a: SelfDrivenRunAssessment, caps: AssistAutonomyCaps): boolean {
  return a.count > caps.maxSelfDrivenRuns || a.elapsedMs > caps.maxLoopWallClockMs;
}

/** Which limit it was, for the message to the model. */
export function reachedLimit(a: SelfDrivenRunAssessment, caps: AssistAutonomyCaps): string {
  return a.count > caps.maxSelfDrivenRuns ? `the automatic test-run limit (${caps.maxSelfDrivenRuns})` : `the time limit (${caps.maxLoopWallClockMs / 1000} seconds of work)`;
}
