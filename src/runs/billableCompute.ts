/** One attempt of a run, as the triggers of AddFlowRunsComputeAttempts and AddComputeLossAllowance write it. `ms` is missing while it runs. */
export interface ComputeAttempt {
  attempt: number;
  ms?: number;
  /** How much of `ms` went into steps whose output the next attempt went on with. */
  kept?: number;
  /** It had begun to write to the outside. */
  wrote?: boolean;
  /** The platform lost it: `ms` ends at its last sign of life, `seen` (epoch ms). */
  lost?: boolean;
  seen?: number;
  /** Lost, and not charged for it. */
  free?: boolean;
  /** Lost, and it would be free, but the organization has used up its allowance: so many of `ms` are charged (D117). */
  overAllowance?: number;
  /** Lost because our worker was told to stop. Does not use up the allowance. */
  stopped?: boolean;
}

/** Work that is repeated in these attempts is free. */
const ATTEMPTS_THAT_MAY_REPEAT = 3;

/**
 * The compute that a run is charged for (D44, D96, D98; svc-986-03): of the first three
 * attempts all work that was kept, and of the rest, which the next attempt did again, only
 * the longest; every further attempt in full. A free attempt (lost, see the trigger) is
 * neither charged nor one of the three. Of one that is only partly free, the rest counts like
 * the time of any attempt. One that failed because the database or Vault did not
 * answer while its worker lived is charged: it cannot safely be told from a fault of the flow.
 * Null when no attempt has ended.
 */
export function billableCompute(attempts: ComputeAttempt[] | null | undefined): number | null {
  const ended = (attempts ?? []).filter((a) => a.ms !== undefined);
  if (ended.length === 0) return null;
  const counted = ended.filter((a) => !a.free).map((a) => ({ ms: a.overAllowance ?? a.ms!, kept: a.kept ?? 0 }));
  const first = counted.slice(0, ATTEMPTS_THAT_MAY_REPEAT);
  const further = counted.slice(ATTEMPTS_THAT_MAY_REPEAT);
  const sum = (ms: number[]): number => ms.reduce((a, b) => a + b, 0);
  return sum(first.map((a) => a.kept)) + Math.max(0, ...first.map((a) => a.ms - a.kept)) + sum(further.map((a) => a.ms));
}

/** Is no attempt charged? Then there is nothing to charge, not even the smallest amount. */
export const allFree = (attempts: ComputeAttempt[]): boolean => attempts.every((a) => a.free);
