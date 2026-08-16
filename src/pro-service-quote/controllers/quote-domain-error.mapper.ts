import { ConflictException } from '@nestjs/common';
import { ActiveRequestError, ConcurrentModificationError, IllegalTransitionError } from '../errors.js';

/**
 * Single source of truth for how this module's domain errors map to HTTP.
 *
 * proservicequ-1-2: the org controller mapped `IllegalTransitionError` to a 409
 * inline while the admin controller mapped nothing, so an illegal admin
 * transition (e.g. PATCH /admin/pro-service-quotes/:id {status:'OPEN'} on an
 * already-CLOSED quote) escaped `patchAdmin` unmapped and surfaced as a 500 —
 * an operator input error reported as a server fault, and noise in error
 * tracking. Both controllers now funnel through this one helper so a third
 * route cannot inherit a partial copy of the mapping.
 *
 * Call it from a `catch` and re-throw whatever it does not recognise:
 *
 * ```ts
 * try { ... } catch (err) { mapQuoteDomainError(err); throw err; }
 * ```
 *
 * It deliberately returns `void` rather than `never` — an unrecognised error
 * must keep propagating unchanged (svc-29-F6/SVC-BUG-033: infrastructure
 * failures must stay 5xx and visible, never be flattened into a 4xx).
 */
export function mapQuoteDomainError(err: unknown): void {
  if (err instanceof ActiveRequestError) {
    // Object body (not a bare string): web keys the "already pending" copy off
    // this exact `code` — see ProServiceQuoteSubmitModal's errorAlreadyPending.
    throw new ConflictException({ code: 'ps_request_active' });
  }
  if (err instanceof IllegalTransitionError) {
    throw new ConflictException(err.message);
  }
  if (err instanceof ConcurrentModificationError) {
    // psq-1: a lost optimistic-lock race on a status transition. 409 so the
    // client reloads and re-decides; the loser must never have double-emitted.
    throw new ConflictException({ code: 'ps_quote_conflict' });
  }
}
