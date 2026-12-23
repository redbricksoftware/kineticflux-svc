import { BadRequestException, Logger } from '@nestjs/common';
import { AssistProviderENUM, ProviderSourceENUM } from '@kineticflux/shared-dto';
import { outboxOver } from '../../../test/helpers/usageOutboxKit.js';
import type { UsageOutboxService } from '../../token-svc/services/usageOutbox.service.js';
import { AssistUsageRecorder, buildAssistUsageBody, type AssistUsageInput } from './assistUsageRecorder.service.js';

const ORG_ID = '00000000-0000-4000-8000-000000000000';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const CREDIT_RES_ID = '22222222-2222-4222-8222-222222222222';

function input(overrides: Partial<AssistUsageInput> = {}): AssistUsageInput {
  return {
    organizationId: ORG_ID,
    eventName: 'assist_turn',
    idempotencyKey: MESSAGE_ID,
    source: 'platform',
    provider: AssistProviderENUM.ANTHROPIC,
    modelId: 'claude-sonnet-5-6',
    usage: { inputTokens: 1200, outputTokens: 340, cacheCreationTokens: 88, cacheReadTokens: 9000 },
    occurredAt: new Date('2026-08-01T12:00:00.000Z'),
    ...overrides,
  };
}

/** The real outbox before a token-svc that answers with `recordUsageAdmin`; without a database if `down`. */
function fakeTokenSvc(recordUsageAdmin: jest.Mock, down = false): UsageOutboxService {
  return outboxOver({ recordUsageAdmin }, { down }).outbox;
}

describe('buildAssistUsageBody', () => {
  it('serializes every token counter as a string and maps cacheCreation → cacheWrite (the token-svc field name)', () => {
    const body = buildAssistUsageBody(input());
    expect(body.inputTokens).toBe('1200');
    expect(body.outputTokens).toBe('340');
    expect(body.cacheWriteTokens).toBe('88');
    expect(body.cacheReadTokens).toBe('9000');
  });

  it('lowercases the provider into `llm` and passes the model id through verbatim', () => {
    const body = buildAssistUsageBody(input({ provider: AssistProviderENUM.ANTHROPIC }));
    expect(body.llm).toBe('anthropic');
    expect(body.model).toBe('claude-sonnet-5-6');
  });

  // token-svc prices the charge from its OWN catalog off these token counts.
  // Putting a cost on the wire would either be ignored or (worse) become the
  // billing basis — svc's estimate is not authoritative. Diagnosis parity.
  it('carries NO cost field and NO tierKey — token-svc prices from its own catalog', () => {
    const body = buildAssistUsageBody(input()) as unknown as Record<string, unknown>;
    expect('costCents' in body).toBe(false);
    expect('costUsd' in body).toBe(false);
    expect('tierKey' in body).toBe(false);
    expect('tierVersion' in body).toBe(false);
  });

  it('omits the reservation key entirely when there is no hold (not an `undefined` value)', () => {
    const body = buildAssistUsageBody(input({ source: 'org' })) as unknown as Record<string, unknown>;
    expect('creditReservationId' in body).toBe(false);
  });

  it('spreads the reservation handle only when it is a non-empty id', () => {
    const held = buildAssistUsageBody(input({ creditReservationId: CREDIT_RES_ID }));
    expect(held.creditReservationId).toBe(CREDIT_RES_ID);

    const nulls = buildAssistUsageBody(input({ creditReservationId: null })) as unknown as Record<string, unknown>;
    expect('creditReservationId' in nulls).toBe(false);
  });

  it('uses the caller-supplied idempotency key and event name, and an ISO occurredAt', () => {
    const body = buildAssistUsageBody(input({ eventName: 'assist_title', idempotencyKey: `assist-title:${MESSAGE_ID}` }));
    expect(body.name).toBe('assist_title');
    expect(body.idempotencyKey).toBe(`assist-title:${MESSAGE_ID}`);
    expect(body.occurredAt).toBe('2026-08-01T12:00:00.000Z');
  });

  it('stamps assistPlatformKey in metadata for a platform turn only, and merges caller metadata', () => {
    const platform = buildAssistUsageBody(input({ metadata: { conversationId: 'conv-1' } }));
    expect(platform.metadata).toEqual({ conversationId: 'conv-1', assistPlatformKey: true });

    const byo = buildAssistUsageBody(input({ source: 'org', metadata: { conversationId: 'conv-1' } }));
    expect(byo.metadata).toEqual({ conversationId: 'conv-1' });
  });
});

/**
 * ASSIST-PLATFORM-COST-CENTER (ruling #19) — the third providerSource outcome.
 *
 * `platformBilling` splits what used to be one arm: platform-funded spend the
 * org is charged for (PLATFORM — token-svc consumes credits priced from actual
 * cost at the peg) vs. platform-funded spend the platform absorbs
 * (PLATFORM_COST_CENTER — cost recorded, zero credits). Two sites need the
 * second: the pro-service quote draft and the community-template screen.
 */
describe('buildAssistUsageBody — platformBilling', () => {
  it('defaults to charging the org, so a site that omits it can never silently start absorbing revenue', () => {
    expect(buildAssistUsageBody(input()).providerSource).toBe(ProviderSourceENUM.PLATFORM);
    expect(buildAssistUsageBody(input({ platformBilling: 'CHARGE_ORG' })).providerSource).toBe(ProviderSourceENUM.PLATFORM);
  });

  it("'COST_CENTER' on a platform-funded call books to the absorbed arm", () => {
    expect(buildAssistUsageBody(input({ platformBilling: 'COST_CENTER' })).providerSource).toBe(ProviderSourceENUM.PLATFORM_COST_CENTER);
  });

  // Negative control for the flag itself. Were `absorbed` computed from
  // `platformBilling` alone (dropping the `source === 'platform'` conjunct), a
  // BYO call from a cost-center site would be relabelled as platform spend we
  // absorbed — inventing platform cost out of a call the client paid for.
  it("is inert for a BYO call — the client's own key paid, so there is nothing to absorb", () => {
    for (const source of ['org', 'user'] as const) {
      expect(buildAssistUsageBody(input({ source, platformBilling: 'COST_CENTER' })).providerSource).toBe(ProviderSourceENUM.BYO);
    }
  });

  // The two platform arms must stay distinguishable on the wire: one charges the
  // org's flux credits, the other does not. Same body otherwise.
  it('the two platform arms emit different providerSource values', () => {
    const charged = buildAssistUsageBody(input({ platformBilling: 'CHARGE_ORG' }));
    const absorbed = buildAssistUsageBody(input({ platformBilling: 'COST_CENTER' }));
    expect(charged.providerSource).not.toBe(absorbed.providerSource);
    // Both were funded by the platform key, so both carry the durable metadata
    // stamp — that fact is independent of how token-svc billed it.
    expect(absorbed.metadata).toMatchObject({ assistPlatformKey: true });
  });
});

describe('AssistUsageRecorder.recordAssistUsage', () => {
  it("posts the built body to token-svc and answers 'posted'", async () => {
    const recordUsageAdmin = jest.fn().mockResolvedValue({ id: 'evt-1', replayed: false, costCents: '3', costUsd: '0.03' });
    const recorder = new AssistUsageRecorder(fakeTokenSvc(recordUsageAdmin));

    await expect(recorder.recordAssistUsage(input())).resolves.toBe('posted');
    expect(recordUsageAdmin).toHaveBeenCalledTimes(1);
    expect(recordUsageAdmin).toHaveBeenCalledWith(buildAssistUsageBody(input()));
  });

  // TokenSvcClientService's axios instance uses validateStatus 200-499, so a 4xx
  // does NOT reject at the transport layer — `run()` converts it into a thrown
  // HttpException instead. Either way the recorder must swallow it: a metering
  // failure can never break the user's Assist turn.
  it("catches a 4xx (thrown as an HttpException by the client) and answers 'waiting' without throwing: it is kept and sent again (D105)", async () => {
    const recordUsageAdmin = jest.fn().mockRejectedValue(new BadRequestException('invalid body'));
    const recorder = new AssistUsageRecorder(fakeTokenSvc(recordUsageAdmin));

    await expect(recorder.recordAssistUsage(input())).resolves.toBe('waiting');
  });

  it("catches a transport failure and answers 'failed' without throwing when the usage could not be kept either", async () => {
    const recordUsageAdmin = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const recorder = new AssistUsageRecorder(fakeTokenSvc(recordUsageAdmin, true));

    await expect(recorder.recordAssistUsage(input({ source: 'user' }))).resolves.toBe('failed');
  });

  // Negative control for the two tests above: the SAME assertion style must be
  // able to observe success, so 'failed' is really being produced by the catch
  // and not by a method that returns 'failed' unconditionally.
  it('a non-throwing client yields posted — the failure tests are not vacuous', async () => {
    const recorder = new AssistUsageRecorder(fakeTokenSvc(jest.fn().mockResolvedValue({})));
    await expect(recorder.recordAssistUsage(input({ source: 'org' }))).resolves.toBe('posted');
  });

  // With the database away as well the WARN is the record, so it has to carry
  // everything a manual replay needs. Asserting its contents is not log-text
  // pedantry: drop a field and a lost charge becomes unrecoverable.
  it.each([
    ['could not be kept either', true],
    ['is kept and sent again', false],
  ])('logs every field a manual replay needs when the post fails, and that it %s', async (fate, down) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const recorder = new AssistUsageRecorder(fakeTokenSvc(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), down));
      await recorder.recordAssistUsage(input({ idempotencyKey: MESSAGE_ID }));

      const line = String((warn.mock.calls as unknown as unknown[][])[0][0]);
      for (const fragment of [ORG_ID, 'assist_turn', MESSAGE_ID, 'source=platform', 'llm=anthropic', 'model=claude-sonnet-5-6', 'in=1200', 'out=340', 'cacheWrite=88', 'cacheRead=9000', '2026-08-01T12:00:00.000Z', fate]) {
        expect(line).toContain(fragment);
      }
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * The credit-hold verdict now rides back on the usage response (token-svc
 * `4b3e49f`), so the settle path finally learns what became of the hold it
 * named — without the second `/credit/consume` round-trip that used to be the
 * only way to see it.
 *
 * It is handled HERE rather than at the five Assist call sites for the reason
 * this class exists: the wire shape and the failure posture live in one place.
 *
 * What `expired` can and cannot mean at this point is the whole design: the LLM
 * call already happened and the charge already landed, so there is nothing to
 * refuse and nothing to repair. token-svc's PLATFORM arm prices credits from
 * the event's own cost, so the org IS billed correctly either way; what was lost
 * is the netting, and what was gained is the knowledge that this org may now be
 * over its cap because the reaper handed its capacity back mid-turn. That is an
 * operational fact, so it gets a WARN and a counter, not an exception.
 */
describe('AssistUsageRecorder — the credit-hold verdict on the usage response', () => {
  function recorderReturning(response: Record<string, unknown>) {
    const recordUsageAdmin = jest.fn().mockResolvedValue(response);
    return { recorder: new AssistUsageRecorder(fakeTokenSvc(recordUsageAdmin)), recordUsageAdmin };
  }

  it('WARNs with the org and the reservation id when token-svc reports the hold EXPIRED', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { recorder } = recorderReturning({ id: 'evt-1', replayed: false, costCents: '10', costUsd: '$0.10', creditHoldStatus: 'expired' });
      await recorder.recordAssistUsage(input({ creditReservationId: CREDIT_RES_ID }));

      expect(warn).toHaveBeenCalledTimes(1);
      const line = String((warn.mock.calls as unknown as unknown[][])[0][0]);
      // The ids are what makes the line actionable — an operator has to be able
      // to find WHICH org and WHICH hold. Case-insensitive on the condition
      // itself so the assertion pins the meaning, not the prose.
      for (const fragment of [ORG_ID, CREDIT_RES_ID, 'assist_turn']) {
        expect(line).toContain(fragment);
      }
      expect(line).toMatch(/expired/i);
    } finally {
      warn.mockRestore();
    }
  });

  /**
   * Negative control. `consumed` is the ordinary settle and `noop` an
   * already-settled handle; `null` covers a replay, a hold-less post and a
   * pre-`4b3e49f` token-svc. Warning on any of them would make the signal
   * worthless — an alert that fires on every Assist turn is not an alert — and
   * without this case the test above passes on a recorder that warns
   * unconditionally.
   */
  it.each([
    ['consumed', { creditHoldStatus: 'consumed' }],
    ['noop', { creditHoldStatus: 'noop' }],
    ['an explicit null', { creditHoldStatus: null }],
    ['an absent field (older token-svc)', {}],
  ])('stays silent on %s', async (_label, verdict) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { recorder } = recorderReturning({ id: 'evt-1', replayed: false, costCents: '10', costUsd: '$0.10', ...verdict });
      await recorder.recordAssistUsage(input({ creditReservationId: CREDIT_RES_ID }));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // A dead hold is not a failed post: the event was recorded and the org was
  // charged. Reporting 'failed' here would make callers stamp a lost-charge
  // advisory over a charge that actually landed.
  it("still answers 'posted' when the hold expired — the charge landed", async () => {
    const { recorder } = recorderReturning({ id: 'evt-1', replayed: false, costCents: '10', costUsd: '$0.10', creditHoldStatus: 'expired' });
    await expect(recorder.recordAssistUsage(input({ creditReservationId: CREDIT_RES_ID }))).resolves.toBe('posted');
  });

  /**
   * The regression guard on the workaround this change retires: the verdict
   * comes back on the POST svc was already making, so settling a hold must cost
   * exactly ONE token-svc round-trip. Reintroducing the `/credit/consume` call
   * would double-count the hold against its own charge for the width of the
   * second request — which is precisely why it was only ever a workaround.
   */
  it('settles the hold in ONE round-trip — no separate consumeCredits call', async () => {
    const recordUsageAdmin = jest.fn().mockResolvedValue({ id: 'evt-1', replayed: false, costCents: '10', costUsd: '$0.10', creditHoldStatus: 'expired' });
    const consumeCredits = jest.fn();
    const recorder = new AssistUsageRecorder(outboxOver({ recordUsageAdmin, consumeCredits } as never).outbox);

    await recorder.recordAssistUsage(input({ creditReservationId: CREDIT_RES_ID }));

    expect(recordUsageAdmin).toHaveBeenCalledTimes(1);
    expect(consumeCredits).not.toHaveBeenCalled();
  });
});
