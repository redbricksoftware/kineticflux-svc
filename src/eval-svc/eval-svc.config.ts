import { isDeployedEnv } from '../shared/config/isDeployedEnv.js';
import { requirePosIntEnv } from '../shared/config/requirePosIntEnv.js';
import { EVAL_SVC_ENABLED_ENV, isEvalSvcEnabled } from '../shared/config/optionalServices.js';

/**
 * Config factory for the eval-svc proxy module.
 * Registered as a plain function — not a NestJS ConfigModule factory —
 * because the proxy service reads it via constructor injection.
 *
 * Fail-fast in production when EVAL_INTERNAL_TOKEN is absent.
 */
export function evalSvcConfig(): { baseURL: string; internalToken: string; timeoutMs: number; connectTimeoutMs: number; sseMaxConnections: number; sseMaxDurationMs: number } {
  const baseURL = process.env.EVAL_SVC_BASE_URL ?? 'http://eval-svc:3002';
  const internalToken = process.env.EVAL_INTERNAL_TOKEN ?? '';
  // Number(env)-fail-open sweep: a malformed value used to silently resolve to
  // NaN (SVC-BUG-307 flagged the resulting `active > NaN` always-false /
  // `setTimeout(fn, NaN)` immediate-fire fallout). Refuse to boot instead.
  const timeoutMs = requirePosIntEnv('EVAL_SVC_TIMEOUT_MS', process.env.EVAL_SVC_TIMEOUT_MS, 15000);
  // RES-SVC-14: the SSE route runs with `timeout: 0` because the BODY is
  // long-lived — but that also removed any bound on the CONNECT phase, so a
  // blackholed eval-svc held the browser's EventSource open forever. This
  // budget covers only the connect (it is cleared the moment response headers
  // arrive); the body then streams unbounded as before.
  const connectTimeoutMs = requirePosIntEnv('EVAL_SVC_CONNECT_TIMEOUT_MS', process.env.EVAL_SVC_CONNECT_TIMEOUT_MS, 5000);
  const sseMaxConnections = requirePosIntEnv('EVAL_SVC_SSE_MAX_CONNECTIONS', process.env.EVAL_SVC_SSE_MAX_CONNECTIONS, 50);
  const sseMaxDurationMs = requirePosIntEnv('EVAL_SVC_SSE_MAX_DURATION_MS', process.env.EVAL_SVC_SSE_MAX_DURATION_MS, 1_800_000); // like SSE_MAX_STREAM_MS of eval-svc

  // W13: Fail-fast when EVAL_INTERNAL_TOKEN is absent in deployed environments.
  // The check is intentionally broader than prod-only: staging also requires
  // the token.
  //
  // The dev-only exemption applies ONLY when NODE_ENV is explicitly,
  // normalized 'development' or 'test' (isDeployedEnv()'s fail-safe allowlist,
  // SVC-SEC-009) — retained because eval-svc may not be running locally. An
  // UNSET NODE_ENV counts as DEPLOYED and throws here — it is NOT treated as
  // dev. Local dev is unaffected: `.env`/`.env.example` ship
  // `NODE_ENV=development` on line 1, so a real dev boot always has it set;
  // unit tests are unaffected (NODE_ENV=test).
  if (internalToken === '' && isDeployedEnv() && isEvalSvcEnabled()) {
    throw new Error(`EVAL_INTERNAL_TOKEN is required in deployed environments, or ${EVAL_SVC_ENABLED_ENV}=false for an installation without eval-svc`);
  }

  return { baseURL, internalToken, timeoutMs, connectTimeoutMs, sseMaxConnections, sseMaxDurationMs };
}

export type EvalSvcConfig = ReturnType<typeof evalSvcConfig>;
