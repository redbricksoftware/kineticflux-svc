/** One attempt of a run, as the trigger of AddFlowRunsComputeAttempts writes it. `ms` is missing while it runs. */
export interface ComputeAttempt {
  attempt: number;
  ms?: number;
  /** The platform lost it. */
  lost?: boolean;
}

/** Of so many attempts only the longest is charged. */
const ATTEMPTS_FOR_THE_PRICE_OF_ONE = 3;

/**
 * The compute that a run is charged for (D44, svc-986-03): of the first three attempts the
 * longest, and every further one in full. An attempt that the platform lost is neither
 * charged nor one of the three. One that failed because the database or Vault did not answer
 * while its worker lived is charged: it cannot safely be told from a fault of the flow. Null when no attempt has ended.
 */
export function billableCompute(attempts: ComputeAttempt[] | null | undefined): number | null {
  const ended = (attempts ?? []).filter((a) => a.ms !== undefined);
  if (ended.length === 0) return null;
  const counted = ended.filter((a) => !a.lost).map((a) => a.ms!);
  const further = counted.slice(ATTEMPTS_FOR_THE_PRICE_OF_ONE);
  return Math.max(0, ...counted.slice(0, ATTEMPTS_FOR_THE_PRICE_OF_ONE)) + further.reduce((sum, ms) => sum + ms, 0);
}

/** Did the platform lose every attempt? Then there is nothing to charge. */
export const onlyLost = (attempts: ComputeAttempt[]): boolean => attempts.every((a) => a.lost);
