import { HttpException } from '@nestjs/common';

// 4xx codes that WILL succeed on a later retry — must stay retryable, never
// classified as a permanent drop. 408 Request Timeout, 429 Too Many Requests.
const RETRYABLE_4XX = new Set<number>([408, 429]);

/**
 * Best-effort HTTP status of a token-svc failure. The svc token-svc client maps
 * every upstream 4xx to a NestJS HttpException subclass; direct axios errors
 * carry `response.status`. Returns undefined when no status is discoverable.
 */
export function tokenSvcStatus(err: unknown): number | undefined {
  if (err instanceof HttpException) return err.getStatus();
  const rec = err as { response?: { status?: unknown }; status?: unknown } | null | undefined;
  const s = rec?.response?.status ?? rec?.status;
  return typeof s === 'number' ? s : undefined;
}

/**
 * True when a token-svc failure is a PERMANENT client error that re-submitting
 * cannot fix (e.g. a well-formed-but-uncatalogued model → 400). Excludes 408/429,
 * which are transient 4xx and must keep their retry path. 5xx / timeouts / network
 * errors are transient by definition and return false.
 */
export function isPermanentTokenSvcError(err: unknown): boolean {
  const s = tokenSvcStatus(err);
  return s !== undefined && s >= 400 && s < 500 && !RETRYABLE_4XX.has(s);
}
