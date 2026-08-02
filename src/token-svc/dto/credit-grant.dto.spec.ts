import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCreditGrantDTO } from './credit.dto.js';

async function errorsFor(obj: Record<string, unknown>) {
  const dto = plainToInstance(CreateCreditGrantDTO, obj);
  return validate(dto);
}

const VALID_PAYLOAD = {
  amountCredits: '500',
  reason: 'Support case #4821 — customer overcharged, manual restitution.',
  idempotencyKey: 'ops-grant:4821',
};

/**
 * FLUX-UX-3 C2 (T5) — svc's CALLER-FACING request DTO for
 * POST admin/token-svc/orgs/:id/credit/grants. No `actorUserId` field: svc
 * derives that from the verified JWT, not from the request body (see the
 * class docstring in credit.dto.ts).
 */
describe('CreateCreditGrantDTO (svc proxy) — FLUX-UX-3 C2 (T5)', () => {
  it('accepts a valid positive-amount payload', async () => {
    const errors = await errorsFor(VALID_PAYLOAD);
    expect(errors).toHaveLength(0);
  });

  it('accepts a valid negative-amount (clawback) payload', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: '-200' });
    expect(errors).toHaveLength(0);
  });

  it('rejects a missing reason', async () => {
    const { reason: _omit, ...without } = VALID_PAYLOAD;
    const errors = await errorsFor(without);
    expect(errors.some((e) => e.property === 'reason')).toBe(true);
  });

  it('rejects an empty-string reason', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, reason: '' });
    expect(errors.some((e) => e.property === 'reason')).toBe(true);
  });

  it('rejects a missing idempotencyKey', async () => {
    const { idempotencyKey: _omit, ...without } = VALID_PAYLOAD;
    const errors = await errorsFor(without);
    expect(errors.some((e) => e.property === 'idempotencyKey')).toBe(true);
  });

  it('rejects "1.5" (decimal) as amountCredits', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: '1.5' });
    expect(errors.some((e) => e.property === 'amountCredits')).toBe(true);
  });

  it('rejects "abc" as amountCredits', async () => {
    const errors = await errorsFor({ ...VALID_PAYLOAD, amountCredits: 'abc' });
    expect(errors.some((e) => e.property === 'amountCredits')).toBe(true);
  });
});
