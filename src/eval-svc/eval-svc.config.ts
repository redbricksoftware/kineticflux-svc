/**
 * Config factory for the eval-svc proxy module.
 * Registered as a plain function — not a NestJS ConfigModule factory —
 * because the proxy service reads it via constructor injection.
 *
 * Fail-fast in production when EVAL_INTERNAL_TOKEN is absent.
 */
export function evalSvcConfig(): { baseURL: string; internalToken: string } {
  const baseURL = process.env.EVAL_SVC_BASE_URL ?? 'http://eval-svc:3002';
  const internalToken = process.env.EVAL_INTERNAL_TOKEN ?? '';

  if (internalToken === '' && process.env.NODE_ENV === 'production') {
    throw new Error('EVAL_INTERNAL_TOKEN is required in production');
  }

  return { baseURL, internalToken };
}

export type EvalSvcConfig = ReturnType<typeof evalSvcConfig>;
