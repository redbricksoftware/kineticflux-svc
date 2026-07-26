/**
 * Wire-contract guard for the svc → token-svc usage POST body when it carries
 * reservation handles (WS-D/R4 item 3).
 *
 * `DiagnosisJobService.recordUsage` builds a body that may include
 * `budgetReservationId` / `creditReservationId`. token-svc validates the
 * incoming body under `{ whitelist, forbidNonWhitelisted }` against its OWN
 * `PostAdminUsageDto` subclass — which declares those two fields — NOT against
 * shared-dto's bare `PostAdminUsageDTO`, which does not.
 *
 * That distinction is the whole reason `PostAdminUsageWithHoldsDTO` exists, and
 * the second test below pins it: validating the same body against the bare
 * shared DTO must FAIL. If someone ever "simplifies" the mirror away, that test
 * goes green in the wrong direction and this comment explains why it mattered —
 * sending an undeclared key to token-svc 400s the entire post, so the spend
 * silently fails to bill.
 *
 * Sibling of `runEvents/services/runEventsConsumer.usageBody.contract.spec.ts`,
 * which pins the flow-run ingress body against the bare DTO.
 */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PostAdminUsageDTO, PostAdminUsageWithHoldsDTO } from '../../token-svc/dto/index.js';

const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };

const BUDGET_RES_ID = '11111111-1111-4111-8111-111111111111';
const CREDIT_RES_ID = '22222222-2222-4222-8222-222222222222';

/** The exact shape recordUsage builds. */
function diagnosisUsageBody(overrides: Record<string, unknown> = {}) {
  return {
    orgId: '00000000-0000-4000-8000-000000000000',
    name: 'auto_diagnosis',
    occurredAt: '2026-07-26T00:00:00.000Z',
    llm: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: '30000',
    outputTokens: '1500',
    cacheWriteTokens: '0',
    cacheReadTokens: '0',
    idempotencyKey: '33333333-3333-4333-8333-333333333333',
    providerSource: 'BYO',
    metadata: { flowId: 'flow-1', flowRunId: 'run-1', diagnosisId: 'diag-1' },
    ...overrides,
  };
}

describe('svc → token-svc diagnosis usage body ⟷ PostAdminUsageWithHoldsDTO contract', () => {
  it('validates a body with no reservation handles (unchanged from before R4)', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody());
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a body carrying budgetReservationId', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ budgetReservationId: BUDGET_RES_ID }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a body carrying creditReservationId', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ creditReservationId: CREDIT_RES_ID }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a body carrying BOTH handles', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ budgetReservationId: BUDGET_RES_ID, creditReservationId: CREDIT_RES_ID }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  // R1: the platform-key branch posts PLATFORM instead of BYO. If shared-dto's
  // @IsEnum on providerSource ever loses that member — a pin rollback, a
  // hand-edited enum — token-svc 400s the post and platform-funded spend stops
  // billing again, silently, exactly the way SVC-DIAG-16 did.
  it('validates providerSource=PLATFORM (the platform-key branch)', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ providerSource: 'PLATFORM' }));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('rejects a providerSource outside the enum — the field is really enum-validated, not a free string', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ providerSource: 'PLATFROM' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('rejects a non-UUID reservation handle (token-svc validates with @IsUUID)', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ budgetReservationId: 'resv-1' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('still rejects an unknown top-level property — the mirror widens the DTO by exactly two fields, not arbitrarily', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, diagnosisUsageBody({ injected: 'evil' }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('the BARE shared-dto PostAdminUsageDTO rejects the handles — which is why the mirror exists', () => {
    const dto = plainToInstance(PostAdminUsageDTO, diagnosisUsageBody({ budgetReservationId: BUDGET_RES_ID }));
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });
});
