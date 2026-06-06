export interface AssistAutonomyCaps {
  maxSelfDrivenRuns: number;
  maxLoopWallClockMs: number;
}
export const DEFAULT_AUTONOMY_CAPS: AssistAutonomyCaps = { maxSelfDrivenRuns: 3, maxLoopWallClockMs: 120_000 };
/** Org-config override deferred (B1). Returns the resolved default for now. */
export function resolveAutonomyCaps(): AssistAutonomyCaps { return { ...DEFAULT_AUTONOMY_CAPS }; }
