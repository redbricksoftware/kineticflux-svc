import { isUUID } from 'class-validator';
import type { Redis } from 'ioredis';
import { getImpersonationContext, runWithImpersonationContext, type ImpersonationContext } from '../platform/helpers/impersonationContext.als.js';

/**
 * "The user asked to cancel this run". RunsCancelService writes it.
 *
 * An on-prem agent only ever calls svc, so the request has to wait here until its
 * next heartbeat, where AgentRuntimeService reads it. (svc-003-04)
 *
 * A cloud worker hears of a cancel over Redis pub/sub, which reaches only those who
 * listen already. It reads this record right after it has subscribed, for a Stop that
 * came before. Key and env name are the same in runner src/worker/redisKeys.ts.
 * Its value says who asked, see RunCanceller; both only look whether it is there.
 */
const KEY_PREFIX = process.env.KF_RUN_CANCEL_REQUEST_KEY_PREFIX ?? 'kf:run:cancel-requested:';

/** Longer than any agent run: the runner clamps a run at 2,147,483 s (24.8 days). */
export const RUN_CANCEL_REQUEST_TTL_SECONDS = 30 * 24 * 60 * 60;

export function runCancelRequestKey(flowRunId: string): string {
  return `${KEY_PREFIX}${flowRunId}`;
}

export interface RunCanceller {
  /** Null: nobody asked, or Redis does not say. */
  actorUserId: string | null;
  /** If it was staff in the place of a customer. */
  impersonation?: ImpersonationContext;
}

export async function requestRunCancel(redis: Redis, flowRunId: string, actorUserId: string): Promise<void> {
  const impersonation = getImpersonationContext();
  // The bare id is what an svc from before svc-969-04 reads.
  const value = impersonation ? JSON.stringify({ actorUserId, impersonation } satisfies RunCanceller) : actorUserId;
  await redis.set(runCancelRequestKey(flowRunId), value, 'EX', RUN_CANCEL_REQUEST_TTL_SECONDS);
}

export async function isRunCancelRequested(redis: Redis, flowRunId: string): Promise<boolean> {
  return (await redis.get(runCancelRequestKey(flowRunId))) !== null;
}

/** For the audit of a run that ended because of it. */
export async function whoCancelledRun(redis: Redis, flowRunId: string): Promise<RunCanceller> {
  const value = await redis.get(runCancelRequestKey(flowRunId)).catch(() => null);
  if (value?.startsWith('{')) return JSON.parse(value) as RunCanceller;
  return { actorUserId: isUUID(value) ? value : null }; // an svc older than 2026-12 wrote '1'
}

/**
 * Whoever ran it reports the end later, in a request of its own. So the audit would not
 * see that the one who cancelled was impersonating, as it does within theirs. (svc-969-04)
 */
export function inPlaceOf<T>(canceller: RunCanceller, emit: () => T): T {
  if (!canceller.impersonation) return emit();
  let result!: T;
  runWithImpersonationContext(canceller.impersonation, () => (result = emit()));
  return result;
}
