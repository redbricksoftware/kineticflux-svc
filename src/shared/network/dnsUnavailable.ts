import { DeadlineExceededError } from '../withDeadline.js';

/** What the resolver of the system (EAI) and that of `resolveSrv` say when they got no answer. */
const NO_DNS_ANSWER = new Set(['EAI_AGAIN', 'ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']);

/** Whether a DNS error says nothing about the name, so that the same question can be answered later (svc-1007-03). */
export function isDnsUnavailable(err: unknown): boolean {
  if (err instanceof DeadlineExceededError) return true;
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: unknown };
  return typeof code === 'string' ? NO_DNS_ANSWER.has(code) : cause !== undefined && isDnsUnavailable(cause);
}
