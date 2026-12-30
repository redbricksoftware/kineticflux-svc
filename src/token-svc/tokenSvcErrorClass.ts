import { HttpException } from '@nestjs/common';

// The token-svc client (`fromUpstream` in token-svc-client.service.ts) maps
// upstream 4xx to a narrow, fixed set of NestJS HttpException subclasses:
// 400, 401, 403, 404, 408, 409, 422, 429 (everything else upstream throws as
// 502, except 503 which throws as 503 — RES-SVC-14 stopped collapsing
// load-shedding and rate-limit signals into 502). Of that
// set, ONLY 400 (malformed submission) and 422 (well-formed-but-uncatalogued,
// e.g. an unrecognized model) are PERMANENT — resubmitting the exact same
// body can never succeed, so these go straight to a durable reject record
// (see isPermanentTokenSvcError below).
//
// 401/403/404/409 are deliberately NOT in the permanent set even though
// they're 4xx: they are typically transient ops issues on token-svc's side
// (key rotation, a mid-deploy blip, a race with org/webhook provisioning —
// see token-svc-provisioning.service.ts's 409-as-already-exists handling)
// rather than a property of the submitted body. Retrying lets these self-heal
// on the normal retry lane; if one never recovers, the 24h age-out belt
// durably parks it with reason 'retry_age_out' instead of retrying forever.
//
// 408/429 are the classic transient 4xx (timeout / rate-limit) and stay retryable. The one
// exception is a 429 for the hard cap of a meter: the time of the event decides which cap
// counts, so sending it later changes nothing.
const PERMANENT_4XX = new Set<number>([400, 422]);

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

/** The machine-readable code in the answer of token-svc. */
function codeOf(err: unknown): unknown {
  const body = err instanceof HttpException ? err.getResponse() : undefined;
  return typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
}

/**
 * True when a token-svc failure is a PERMANENT client error that re-submitting
 * the same body cannot fix (400 malformed, 422 well-formed-but-uncatalogued —
 * e.g. an unrecognized model, and a hard cap that an event of a meter does not pass). Every other status — including 401/403/404/409,
 * 408/429, 5xx, timeouts, and network errors — is transient/retryable and
 * returns false; see PERMANENT_4XX above for why 401/403/404/409 stay off
 * this list despite being 4xx.
 */
export function isPermanentTokenSvcError(err: unknown): boolean {
  const s = tokenSvcStatus(err);
  return s !== undefined && (PERMANENT_4XX.has(s) || codeOf(err) === 'METER_HARD_CAP_EXCEEDED');
}

export const isConflict = (err: unknown): boolean => tokenSvcStatus(err) === 409;

/**
 * Why token-svc does not take an event of a meter although it was reached, or null. For the
 * errors of `UsageMetersService`: there a 404 is an unknown organization, a 403 an inactive one.
 */
export function meterRefusalOf(err: unknown): 'organization' | 'event' | null {
  const status = tokenSvcStatus(err);
  if (status === 403 || status === 404) return 'organization';
  return isPermanentTokenSvcError(err) ? 'event' : null;
}

/** The `reason` of `kf_metering_failures_total` for a failed submission. */
export function classifyMeteringError(err: unknown): string {
  const status = tokenSvcStatus(err);
  if (status !== undefined) {
    if (status >= 500) return 'token_svc_5xx';
    if (status >= 400) return isPermanentTokenSvcError(err) ? 'upstream_rejected' : 'token_svc_4xx_retryable';
  }
  const msg = String((err as Error)?.message ?? err);
  if (msg.includes('timeout') || msg.includes('ETIMEDOUT')) return 'token_svc_timeout';
  if (/\b5[0-9]{2}\b/.test(msg)) return 'token_svc_5xx';
  if (msg.includes('pricing') || msg.includes('No pricing')) return 'pricing_cache_miss';
  return 'unknown';
}
