import type { Redis } from 'ioredis';

/**
 * "The user asked to cancel this run", for a run that an on-prem agent executes.
 *
 * A cloud worker hears of a cancel over Redis pub/sub. An agent only ever calls
 * svc, so the request has to wait here until its next heartbeat. RunsCancelService
 * writes it and AgentRuntimeService reads it, both over SHARED_REDIS_CLIENT.
 * (svc-003-04)
 */
const KEY_PREFIX = process.env.KF_RUN_CANCEL_REQUEST_KEY_PREFIX ?? 'kf:run:cancel-requested:';

/** Longer than any agent run: the runner clamps a run at 2,147,483 s (24.8 days). */
export const RUN_CANCEL_REQUEST_TTL_SECONDS = 30 * 24 * 60 * 60;

export function runCancelRequestKey(flowRunId: string): string {
  return `${KEY_PREFIX}${flowRunId}`;
}

export async function requestRunCancel(redis: Redis, flowRunId: string): Promise<void> {
  await redis.set(runCancelRequestKey(flowRunId), '1', 'EX', RUN_CANCEL_REQUEST_TTL_SECONDS);
}

export async function isRunCancelRequested(redis: Redis, flowRunId: string): Promise<boolean> {
  return (await redis.get(runCancelRequestKey(flowRunId))) !== null;
}
