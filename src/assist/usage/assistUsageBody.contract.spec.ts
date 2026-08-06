/**
 * Wire-contract guard for the svc → token-svc usage POST body that meters an
 * Assist LLM turn.
 *
 * Sibling of `flow-diagnosis/services/diagnosisUsageBody.contract.spec.ts`, and
 * it pins the same three things for the Assist wire:
 *
 *  1. The body validates under token-svc's `{ whitelist, forbidNonWhitelisted }`
 *     options against `PostAdminUsageWithHoldsDTO` — svc's mirror of the DTO
 *     token-svc actually validates with. An undeclared key 400s the whole post,
 *     so the spend silently fails to bill.
 *  2. `providerSource` really is enum-validated, and `PLATFORM` is a member —
 *     the platform-funded arm posts it, and losing that member (a shared-dto pin
 *     rollback, a hand-edited enum) would stop platform Assist spend billing the
 *     same silent way SVC-DIAG-16 did for diagnosis.
 *  3. The bare shared-dto `PostAdminUsageDTO` still REJECTS the reservation
 *     handles — which is why the `WithHolds` mirror exists at all.
 *
 * Unlike the diagnosis sibling (which hand-copies the literal `recordUsage`
 * builds), this validates the output of the REAL builder, `buildAssistUsageBody`.
 * A hand-copied fixture can drift from the producer silently; this one cannot.
 */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { PostAdminUsageDTO, PostAdminUsageWithHoldsDTO } from '../../token-svc/dto/index.js';
import { buildAssistUsageBody, type AssistUsageInput } from './assistUsageRecorder.service.js';

const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };

const ORG_ID = '00000000-0000-4000-8000-000000000000';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const CREDIT_RES_ID = '22222222-2222-4222-8222-222222222222';

function input(overrides: Partial<AssistUsageInput> = {}): AssistUsageInput {
  return {
    organizationId: ORG_ID,
    eventName: 'assist_turn',
    idempotencyKey: MESSAGE_ID,
    source: 'org',
    provider: AssistProviderENUM.ANTHROPIC,
    modelId: 'claude-sonnet-4-6',
    usage: { inputTokens: 30000, outputTokens: 1500, cacheCreationTokens: 0, cacheReadTokens: 0 },
    occurredAt: new Date('2026-08-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('svc → token-svc assist usage body ⟷ PostAdminUsageWithHoldsDTO contract', () => {
  it('validates a body with no reservation handles (the BYO shape)', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, buildAssistUsageBody(input()));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('validates a body carrying the reservation handle (the platform shape)', () => {
    const body = buildAssistUsageBody(input({ source: 'platform', creditReservationId: CREDIT_RES_ID }));
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, body);
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  // bryced ruling 2026-08-06: a BYO turn now takes a hold too (see runTurn),
  // so a BYO body carrying a reservation handle is a REAL shape, not just a
  // platform one — `providerSource: BYO` + `creditReservationId` together.
  it('validates a body carrying the reservation handle on a BYO source too', () => {
    const body = buildAssistUsageBody(input({ source: 'org', creditReservationId: CREDIT_RES_ID }));
    expect(body.providerSource).toBe('BYO');
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, body);
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  it('still rejects an unknown top-level property — the mirror widens the DTO by exactly one field, not arbitrarily', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, { ...buildAssistUsageBody(input()), injected: 'evil' });
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('rejects a providerSource outside the enum — the field is really enum-validated, not a free string', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, { ...buildAssistUsageBody(input()), providerSource: 'PLATFROM' });
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('rejects a non-UUID reservation handle (token-svc validates with @IsUUID)', () => {
    const dto = plainToInstance(PostAdminUsageWithHoldsDTO, { ...buildAssistUsageBody(input({ source: 'platform' })), creditReservationId: 'resv-1' });
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  it('the BARE shared-dto PostAdminUsageDTO rejects the handle — which is why the mirror exists', () => {
    const body = buildAssistUsageBody(input({ source: 'platform', creditReservationId: CREDIT_RES_ID }));
    const dto = plainToInstance(PostAdminUsageDTO, body);
    expect(validateSync(dto, VALIDATION_OPTS).length).toBeGreaterThan(0);
  });

  // Negative control for the test above: without a handle the SAME builder output
  // must pass the bare DTO. If it didn't, the rejection above would be proving
  // something else (a stray field, a bad token string) rather than the handles.
  it('the BARE DTO ACCEPTS a handle-less body — proving the rejection above is about the handles', () => {
    const dto = plainToInstance(PostAdminUsageDTO, buildAssistUsageBody(input()));
    expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
  });

  // The whole billing decision. `assistant` is the one field that must NOT be on
  // this wire: token-svc checks it FIRST and waives credits outright
  // (usage.service.ts `if (creditCtx?.assistant)` → CreditWaiverReasonENUM.ASSISTANT),
  // which would defeat the PLATFORM arm's entire purpose.
  it('maps source=platform → PLATFORM and never sets the credit-waiving `assistant` flag', () => {
    const body = buildAssistUsageBody(input({ source: 'platform' }));
    expect(body.providerSource).toBe('PLATFORM');
    expect('assistant' in body).toBe(false);
  });

  it.each(['user', 'org'] as const)('maps source=%s → BYO (recorded, credits waived by token-svc)', (source) => {
    expect(buildAssistUsageBody(input({ source })).providerSource).toBe('BYO');
  });

  /**
   * ASSIST-PLATFORM-COST-CENTER (ruling #19). The cost-center arm is the newest
   * enum member on this wire, and it is the one most likely to be silently lost:
   * a shared-dto pin rollback, or a token-svc that has not yet deployed the
   * member, turns it into an @IsEnum failure — a 400 on the whole post, which
   * the fire-and-forget recorder swallows. That is why it is pinned here on the
   * exact axis SVC-DIAG-16 was missed on.
   */
  it('the cost-center body validates on the wire — the value is a real enum member, not a hopeful string', () => {
    const body = buildAssistUsageBody(input({ source: 'platform', platformBilling: 'COST_CENTER' }));
    expect(body.providerSource).toBe('PLATFORM_COST_CENTER');
    expect(validateSync(plainToInstance(PostAdminUsageWithHoldsDTO, body), VALIDATION_OPTS)).toHaveLength(0);
  });

  // The absorbed arm must NOT reach for `assistant` either. Both waive credits,
  // so it would appear to work — and would mislabel the row as bundled giveaway
  // in token-svc's credit-recon readout, which is the reason a distinct waiver
  // reason exists at all.
  it('the cost-center body still never sets the credit-waiving `assistant` flag', () => {
    expect('assistant' in buildAssistUsageBody(input({ source: 'platform', platformBilling: 'COST_CENTER' }))).toBe(false);
  });

  // Every call site's label rides the same `name` field, which token-svc validates
  // as @IsNotEmpty @IsString @MaxLength(200). A label that failed validation would
  // 400 the whole post and silently drop that site's spend, so each one is pinned
  // against the real DTO rather than assumed safe because it "looks like a string".
  it.each(['assist_turn', 'assist_title', 'component_assist', 'pro_service_quote', 'community_template_screen'] as const)('event name %s validates on the wire', (eventName) => {
    const body = buildAssistUsageBody(input({ eventName }));
    expect(body.name).toBe(eventName);
    expect(validateSync(plainToInstance(PostAdminUsageWithHoldsDTO, body), VALIDATION_OPTS)).toHaveLength(0);
  });
});
