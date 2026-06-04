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
  const timeoutMs = Number(process.env.EVAL_SVC_TIMEOUT_MS ?? '15000');
  const sseMaxConnections = Number(process.env.EVAL_SVC_SSE_MAX_CONNECTIONS ?? '50');
  const sseMaxDurationMs = Number(process.env.EVAL_SVC_SSE_MAX_DURATION_MS ?? '300000');

  // W13: Fail-fast when EVAL_INTERNAL_TOKEN is absent in deployed environments.
  // The check is intentionally broader than prod-only: staging (NODE_ENV=staging
  // or NODE_ENV=production) also requires the token. The dev-only exemption
  // (no NODE_ENV set, or NODE_ENV=development) is retained because eval-svc may
  // not be running locally. Unit tests are unaffected (NODE_ENV=test).
  const isDeployed = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';
  if (internalToken === '' && isDeployed) {
    throw new Error('EVAL_INTERNAL_TOKEN is required in deployed environments');
  }

  return { baseURL, internalToken, timeoutMs, sseMaxConnections, sseMaxDurationMs };
}

export type EvalSvcConfig = ReturnType<typeof evalSvcConfig>;
