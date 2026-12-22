import nock from 'nock';
import { randomUUID } from 'node:crypto';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';

/**
 * Stand-in for the credit endpoints of token-svc, for every e2e file.
 *
 * The credit gate refuses work when billing does not answer. Nothing answers at
 * TOKEN_SVC_BASE_URL in this suite, so without this each run, Assist turn and
 * diagnosis would be refused before the behaviour under test. By default every
 * organization has credits; `billingAnswers` changes that for a test. The gate
 * itself is not touched.
 *
 * Installed by setup-env.ts, and again on each `nock.cleanAll()`, which also
 * restores the default. The usage endpoints are left out: specs assert on them.
 */
type BillingAnswer = CreditVerdictDTO | 'no answer';

const CREDITS_LEFT = {
  configured: true,
  canProceed: true,
  blockedBy: null,
  billingMode: 'PREPAID',
  allotmentCredits: '100000',
  grantedCredits: '100000',
  spentCredits: '0',
  remainingCredits: '100000',
  overageCapCredits: null,
  effectiveLimitCredits: '100000',
} as CreditVerdictDTO;

let answer: BillingAnswer = CREDITS_LEFT;

/** What billing says from now on, until the next `nock.cleanAll()`. */
export function billingAnswers(next: BillingAnswer): void {
  answer = next;
}

function reply(body: (verdict: CreditVerdictDTO) => Record<string, unknown>) {
  return (_uri: string, _body: nock.Body, done: (err: NodeJS.ErrnoException | null, result: nock.ReplyFnResult) => void): void => {
    if (answer === 'no answer') done(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), [500]);
    else done(null, [200, body(answer)]);
  };
}

export function installBillingStandIn(): void {
  answer = CREDITS_LEFT;
  const expiresAt = () => new Date(Date.now() + 600_000).toISOString();
  const credit = (action: string) => new RegExp(`^/v1/admin/organizations/[^/]+/credit/${action}$`);
  const billing = nock(process.env.TOKEN_SVC_BASE_URL ?? 'http://token-svc.test').persist();
  billing.post(credit('check')).reply(reply((v) => ({ ...v })));
  billing.post(credit('reserve')).reply(reply((v) => ({ ...v, ...(v.canProceed ? { reservationId: randomUUID(), expiresAt: expiresAt() } : { reservationId: null, expiresAt: null }) })));
  billing.post(credit('extend')).reply(reply(() => ({ extended: true, status: 'extended', expiresAt: expiresAt() })));
  billing.post(credit('consume')).reply(reply(() => ({ consumed: true, status: 'consumed' })));
  billing.post(credit('release')).reply(reply(() => ({ released: true, status: 'released' })));
  billing.get('/v1/admin/credit/peg').reply(reply(() => ({ creditValueMicroCents: '1000000', version: 1, effectiveFrom: '2026-01-01T00:00:00.000Z' })));
}
