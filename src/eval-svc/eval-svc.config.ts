import { isDeployedEnv } from '../shared/config/isDeployedEnv.js';
import { requirePosIntEnv } from '../shared/config/requirePosIntEnv.js';

/**
 * Config factory for the eval-svc proxy module.
 * Registered as a plain function — not a NestJS ConfigModule factory —
 * because the proxy service reads it via constructor injection.
 *
 * Fail-fast in production when EVAL_INTERNAL_TOKEN is absent.
 */
export function evalSvcConfig(): { baseURL: string; internalToken: string; timeoutMs: number; sseMaxConnections: number; sseMaxDurationMs: number } {
  const baseURL = process.env.EVAL_SVC_BASE_URL ?? 'http://eval-svc:3002';
  const internalToken = process.env.EVAL_INTERNAL_TOKEN ?? '';
  // Number(env)-fail-open sweep: a malformed value used to silently resolve to
  // NaN (SVC-BUG-307 flagged the resulting `active > NaN` always-false /
  // `setTimeout(fn, NaN)` immediate-fire fallout). Refuse to boot instead.
  const timeoutMs = requirePosIntEnv('EVAL_SVC_TIMEOUT_MS', process.env.EVAL_SVC_TIMEOUT_MS, 15000);
  const sseMaxConnections = requirePosIntEnv('EVAL_SVC_SSE_MAX_CONNECTIONS', process.env.EVAL_SVC_SSE_MAX_CONNECTIONS, 50);
  const sseMaxDurationMs = requirePosIntEnv('EVAL_SVC_SSE_MAX_DURATION_MS', process.env.EVAL_SVC_SSE_MAX_DURATION_MS, 300000);

  // W13: Fail-fast when EVAL_INTERNAL_TOKEN is absent in deployed environments.
  // The check is intentionally broader than prod-only: staging also requires
  // the token. The dev-only exemption (no NODE_ENV set, or NODE_ENV=development)
  // is retained because eval-svc may not be running locally. Unit tests are
  // unaffected (NODE_ENV=test). SVC-SEC-009 family: was an inline
  // `NODE_ENV === 'production' || NODE_ENV === 'staging'` duplicate of the
  // isDeployedEnv() fail-open pattern (no trim/lowercase) — reuse the shared,
  // fail-safe helper instead.
  if (internalToken === '' && isDeployedEnv()) {
    throw new Error('EVAL_INTERNAL_TOKEN is required in deployed environments');
  }

  return { baseURL, internalToken, timeoutMs, sseMaxConnections, sseMaxDurationMs };
}

export type EvalSvcConfig = ReturnType<typeof evalSvcConfig>;
