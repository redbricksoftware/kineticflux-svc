/**
 * eval-svc proxy constants.
 *
 * ASMISC-6: the SSE connection counter must be DISTRIBUTED across replicas, so
 * it lives in Redis under a single global key rather than a per-process integer.
 * Per the Redis-key-constants convention, this literal is defined ONCE here and
 * imported — never inlined at a call site. Env-overridable for isolated test
 * environments that share a Redis instance.
 */
import { requirePosIntEnv } from '../shared/config/requirePosIntEnv.js';

export const EVAL_SVC_SSE_ACTIVE_KEY = process.env.EVAL_SVC_SSE_ACTIVE_KEY ?? 'kf:eval-svc:sse:active';

/**
 * TTL (seconds) on the SSE-active counter key. Acts as a self-healing watchdog:
 * if a pod crashes mid-stream without DECR'ing, the whole counter key expires
 * and resets to 0 rather than leaking a phantom connection forever. Every INCR
 * refreshes the TTL, so an actively-streaming fleet keeps the key alive. Set
 * comfortably above the SSE max-duration so a long-but-healthy stream doesn't
 * trip the watchdog. Env-overridable.
 */
export const EVAL_SVC_SSE_ACTIVE_TTL_S = requirePosIntEnv('EVAL_SVC_SSE_ACTIVE_TTL_S', process.env.EVAL_SVC_SSE_ACTIVE_TTL_S, 2_700);

/** DI token for the eval-svc Redis client (SSE distributed counter). */
export const EVAL_SVC_REDIS_CLIENT = Symbol('EVAL_SVC_REDIS_CLIENT');
