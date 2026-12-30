import { jest as jestEsm } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { limitsUnknown } from '../../../test-support/creditLimits.js';
import { CreditLimitStateService } from '../../token-svc/services/creditLimitState.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { BudgetExceededException } from '../exceptions/budgetExceeded.exception.js';
import { BUDGET_CHECK_UNAVAILABLE_CODE, BudgetGateUnavailableException } from '../exceptions/budgetGateUnavailable.exception.js';
import type { BudgetGate as BudgetGateType, DegradedPosture } from './budgetGate.service.js';

/**
 * kfMetrics is mocked at MODULE level, not spied on, and that is required for
 * this suite to mean anything.
 *
 * No metrics SDK is wired in unit tests, so OTEL's no-op MeterProvider returns
 * THE SAME instrument object for every `createCounter` call — `budgetGateFailOpen`
 * and `budgetGateFailClosed` are literally the same reference. Spying on
 * `.add` therefore cannot tell the two counters apart, and every assertion that
 * a degradation-deny is counted separately from a fail-open would pass
 * vacuously (it did, until this mock replaced the spy: the mid-work and
 * settlement rows below then failed for real, because their fail-OPEN
 * increments were landing in the fail-CLOSED bucket).
 *
 * Two distinct jest mocks make the distinction observable, which is the whole
 * point of the telemetry half of the ruling.
 */
type CounterAdd = jest.Mock<void, [number, Record<string, unknown>]>;

// Held at module scope rather than read back off the mocked KFMetrics object:
// pulling `.add` off its owner trips @typescript-eslint/unbound-method, and
// these references are also what makes the two buckets independently
// observable. (`unstable_mockModule` factories are not hoisted, so consts
// declared above the call are in scope by the time it runs.)
const addOpen = jestEsm.fn() as unknown as CounterAdd;
const addClosed = jestEsm.fn() as unknown as CounterAdd;

jestEsm.unstable_mockModule('../../shared/metrics/kfMetrics.js', () => ({
  KFMetrics: {
    budgetGateFailOpen: { add: addOpen },
    budgetGateFailClosed: { add: addClosed },
  },
}));

const { BudgetGate } = await import('./budgetGate.service.js');
type BudgetGate = BudgetGateType;

/**
 * SVC-SEC-054 ruling #18 (bryced, 2026-08-03) — the budget/credit gate no longer
 * fails open everywhere. The posture is now the CALLER's, because the two
 * classes of caller are structurally different:
 *
 *   ADMISSION (nothing has started) → fail CLOSED. Refusing costs a user an
 *     error toast; allowing opens an unbounded window in which every org's hard
 *     cutoff is off and spend proceeds unmetered.
 *   MID-WORK (the run is already executing and already costing money) → fail
 *     OPEN. Refusing does not recover the spend, it destroys in-flight work.
 *
 * This suite locks in three things: that the posture is honoured, that the
 * argument is REQUIRED at compile time (the mechanism — see the type-level
 * block at the bottom), and that a degradation-deny is distinguishable from an
 * over-cap-deny in both telemetry and the user-facing error.
 */

type TokenSvcStub = {
  creditCheck: jest.Mock;
  reserveCredits: jest.Mock;
  getCreditPeg: jest.Mock;
  extendCredits: jest.Mock;
  consumeCredits: jest.Mock;
  releaseCredits: jest.Mock;
};

const ORG = 'org-1';

async function makeGate(creditLimits = limitsUnknown()): Promise<{ gate: BudgetGate; tokenSvc: TokenSvcStub; failOpen: Array<Record<string, unknown>>; failClosed: Array<Record<string, unknown>> }> {
  const tokenSvc: TokenSvcStub = {
    creditCheck: jest.fn(),
    reserveCredits: jest.fn(),
    getCreditPeg: jest.fn(),
    extendCredits: jest.fn(),
    consumeCredits: jest.fn(),
    releaseCredits: jest.fn(),
  };
  addOpen.mockReset();
  addClosed.mockReset();
  // Attribute bags only — the counter value is always 1 and asserting it adds
  // nothing.
  const failOpen: Array<Record<string, unknown>> = [];
  const failClosed: Array<Record<string, unknown>> = [];
  addOpen.mockImplementation((_v: number, attrs: Record<string, unknown>) => void failOpen.push(attrs ?? {}));
  addClosed.mockImplementation((_v: number, attrs: Record<string, unknown>) => void failClosed.push(attrs ?? {}));

  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [BudgetGate, { provide: TokenSvcClientService, useValue: tokenSvc }, { provide: CreditLimitStateService, useValue: creditLimits }],
  }).compile();
  return { gate: moduleRef.get(BudgetGate), tokenSvc, failOpen, failClosed };
}

/**
 * The REAL call-site list, transcribed from source. Table-driven on purpose: a
 * newly-added call site that skips classification is visible as a row nobody
 * added, and a call site that changes posture is a one-line diff here rather
 * than a silent behaviour change.
 *
 * `invoke` reproduces the exact gate call the named site makes — including which
 * method and which posture — so the row fails if the site's posture is edited
 * without editing this table.
 */
type CallSiteRow = {
  site: string;
  klass: 'admission' | 'mid-work';
  posture: DegradedPosture;
  /** Why this site is in this class — the ruling's question: has billable work already started? */
  because: string;
  invoke: (gate: BudgetGate) => Promise<unknown>;
  /** Which token-svc round-trip is the first one that can degrade for this site. */
  degrades: 'creditCheck' | 'getCreditPeg';
  op: string;
};

const CALL_SITES: CallSiteRow[] = [
  // ── ADMISSION → deny ───────────────────────────────────────────────────────
  {
    site: 'runsEnqueue.enqueue',
    klass: 'admission',
    posture: 'deny',
    because: 'no FlowRun row exists and nothing is dispatched until after this line',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'runsEnqueue.enqueuePartial',
    klass: 'admission',
    posture: 'deny',
    because: 'partial run is still a NEW run — minted after this gate',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'runsEnqueue.enqueueSingleVertex',
    klass: 'admission',
    posture: 'deny',
    because: 'the vertex has not executed; a single-vertex test run still burns compute',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'runsEnqueue.creditBlockReason (schedule and message pollers)',
    klass: 'admission',
    posture: 'deny',
    because: 'nothing is minted yet; the fire stays due and the message stays in its queue',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'templateTestRun.startTestRun',
    klass: 'admission',
    posture: 'deny',
    because: 'ephemeral Flow, FlowRun and queue push all happen below this call',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'assist.service — platform-funded turn (reserve)',
    klass: 'admission',
    posture: 'deny',
    because: 'runs before compaction, system prompt and the first provider stream — no tokens burned yet',
    invoke: (g) => g.reserveCreditsForPlatformCost(ORG, '250', 'deny'),
    degrades: 'getCreditPeg',
    op: 'credit_peg',
  },
  {
    site: 'assist.service — platform-funded turn (read-only fallback)',
    klass: 'admission',
    posture: 'deny',
    because: 'same position in the turn; reached only when a healthy token-svc granted no hold',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'assist.service — BYO turn',
    klass: 'admission',
    posture: 'deny',
    because: 'the gate exists so a credit-less org cannot drive assistant activity with its own key; losing it restores that bypass',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'component-assist.stream$',
    klass: 'admission',
    posture: 'deny',
    because: 'runs before buildProvider and the first LLM call',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'diagnosisEligibility.reserveCreditsFor — BYO arm',
    klass: 'admission',
    posture: 'deny',
    because: 'gate 11 runs before insertUnderLock; no FlowDiagnosis row, no LLM call',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'diagnosisEligibility.reserveCreditsFor — platform arm (reserve)',
    klass: 'admission',
    posture: 'deny',
    because: 'unattended LLM spend nobody asked for at that moment — the least defensible thing to run un-gated',
    invoke: (g) => g.reserveCreditsForPlatformCost(ORG, '250', 'deny'),
    degrades: 'getCreditPeg',
    op: 'credit_peg',
  },
  {
    site: 'diagnosisEligibility.reserveCreditsFor — platform arm (read-only fallback)',
    klass: 'admission',
    posture: 'deny',
    because: 'same position as the reserve it backs up',
    invoke: (g) => g.assertCreditsAvailable(ORG, 'deny'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },

  // ── MID-WORK → allow ───────────────────────────────────────────────────────
  {
    site: 'internalBudget.controller.budgetCheck (runner worker)',
    klass: 'mid-work',
    posture: 'allow',
    because: 'the queue job is claimed and vertices are building — the compute is already being spent',
    invoke: (g) => g.creditVerdict(ORG, 'allow'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
  {
    site: 'agentRuntime.budgetCheck (on-prem agent)',
    klass: 'mid-work',
    posture: 'allow',
    because: 'polled from inside a dispatched run already executing on customer hardware',
    invoke: (g) => g.creditVerdict(ORG, 'allow'),
    degrades: 'creditCheck',
    op: 'credit_check',
  },
];

describe('BudgetGate onDegraded posture (SVC-SEC-054 ruling #18)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('every real call site, with token-svc degraded', () => {
    const admission = CALL_SITES.filter((r) => r.klass === 'admission');
    const midWork = CALL_SITES.filter((r) => r.klass === 'mid-work');

    it('covers both classes (guards against the table silently losing an arm)', () => {
      expect(admission.length).toBeGreaterThan(0);
      expect(midWork.length).toBeGreaterThan(0);
      // Every row's declared posture must match its class — the whole point of
      // the classification. A row that says 'admission' but passes 'allow' is a
      // hole, and a row that says 'mid-work' but passes 'deny' kills live runs.
      for (const row of CALL_SITES) {
        expect(row.posture).toBe(row.klass === 'admission' ? 'deny' : 'allow');
      }
    });

    it.each(admission.map((r) => [r.site, r] as const))('ADMISSION %s DENIES — %s', async (_site, row) => {
      const { gate, tokenSvc, failClosed, failOpen } = await makeGate();
      tokenSvc[row.degrades].mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(row.invoke(gate)).rejects.toBeInstanceOf(BudgetGateUnavailableException);

      expect(failClosed).toEqual([{ op: row.op, gate: 'enforcement', reason: 'error' }]);
      expect(failOpen).toEqual([]);
    });

    it.each(midWork.map((r) => [r.site, r] as const))('MID-WORK %s ALLOWS — %s', async (_site, row) => {
      const { gate, tokenSvc, failClosed, failOpen } = await makeGate();
      tokenSvc[row.degrades].mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(row.invoke(gate)).resolves.toBeNull();

      expect(failOpen).toEqual([{ op: row.op, gate: 'enforcement', reason: 'error' }]);
      expect(failClosed).toEqual([]);
    });

    it.each(admission.map((r) => [r.site, r] as const))('ADMISSION %s denies on a TIMEOUT too, not just an error', async (_site, row) => {
      jest.useFakeTimers();
      const { gate, tokenSvc, failClosed } = await makeGate();
      tokenSvc[row.degrades].mockReturnValue(new Promise(() => {})); // never settles

      const pending = row.invoke(gate);
      const assertion = expect(pending).rejects.toBeInstanceOf(BudgetGateUnavailableException);
      await jest.advanceTimersByTimeAsync(2_000);
      await assertion;

      expect(failClosed).toEqual([{ op: row.op, gate: 'enforcement', reason: 'timeout' }]);
    });
  });

  describe('without token-svc, what svc last knew of the credit limits decides', () => {
    const knownOff = () => {
      const limits = limitsUnknown();
      jest.mocked(limits).areOff.mockResolvedValue(true);
      return limits;
    };

    it.each(CALL_SITES.map((r) => [r.site, r] as const))('%s goes on when they are known to be off, and that is no gate that failed open', async (_site, row) => {
      const { gate, tokenSvc, failClosed, failOpen } = await makeGate(knownOff());
      tokenSvc[row.degrades].mockRejectedValue(new Error('ECONNREFUSED'));

      await row.invoke(gate);

      expect(failClosed).toEqual([]);
      expect(failOpen).toEqual([{ op: row.op, gate: row.klass === 'admission' ? 'no_limits' : 'enforcement', reason: 'error' }]);
    });

    it('does not ask for them while token-svc answers, and keeps what it says', async () => {
      const limits = knownOff();
      const { gate, tokenSvc } = await makeGate(limits);
      tokenSvc.creditCheck.mockResolvedValue({ configured: true, canProceed: false, blockedBy: 'CREDITS', remainingCredits: '0', effectiveLimitCredits: '100' });
      await expect(gate.assertCreditsAvailable(ORG, 'deny')).rejects.toBeInstanceOf(BudgetExceededException);
      expect(jest.mocked(limits).areOff).not.toHaveBeenCalled();
      expect(jest.mocked(limits).remember).toHaveBeenCalledWith(ORG, true, expect.any(Date));

      tokenSvc.reserveCredits.mockResolvedValue({ configured: false, canProceed: true, reservationId: null });
      await gate.reserveCredits(ORG, '1', 'deny');
      expect(jest.mocked(limits).remember).toHaveBeenLastCalledWith(ORG, false, expect.any(Date));
    });
  });

  describe('degradation-deny is distinguishable from over-cap-deny', () => {
    it('uses a DIFFERENT exception type — so no instanceof branch can absorb the other', async () => {
      const { gate, tokenSvc } = await makeGate();
      tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

      const thrown = await gate.assertCreditsAvailable(ORG, 'deny').catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(BudgetGateUnavailableException);
      // The load-bearing half: it must NOT also be a BudgetExceededException,
      // or `AssistService` / `DiagnosisEligibilityService` would report a
      // billing outage as the org's own credit exhaustion.
      expect(thrown).not.toBeInstanceOf(BudgetExceededException);
    });

    it('uses a different wire code and a 503 (retryable) rather than 422 (fix your request)', async () => {
      const { gate, tokenSvc } = await makeGate();
      tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

      const err = (await gate.assertCreditsAvailable(ORG, 'deny').catch((e: unknown) => e)) as BudgetGateUnavailableException;
      const body = err.getResponse() as Record<string, unknown>;

      expect(err.getStatus()).toBe(503);
      expect(body.code).toBe(BUDGET_CHECK_UNAVAILABLE_CODE);
      expect(body.code).not.toBe('BUDGET_EXCEEDED');
      // Honest copy: it must not tell the user anything about their balance.
      expect(String(body.message)).toMatch(/unavailable/i);
      expect(String(body.message)).not.toMatch(/exhaust|out of credit/i);
    });

    it('uses a different COUNTER — an over-cap denial is counted on neither', async () => {
      const { gate, tokenSvc, failOpen, failClosed } = await makeGate();
      tokenSvc.creditCheck.mockResolvedValue({ configured: true, canProceed: false, blockedBy: 'CREDITS', remainingCredits: '0', effectiveLimitCredits: '100' });

      // A healthy gate refusing a genuinely over-cap org.
      await expect(gate.assertCreditsAvailable(ORG, 'deny')).rejects.toBeInstanceOf(BudgetExceededException);

      // Neither series moves: the dependency is fine, the gate worked. This is
      // what lets an alert on fail_closed_total mean "billing is down" and
      // nothing else.
      expect(failClosed).toEqual([]);
      expect(failOpen).toEqual([]);
    });
  });

  describe('posture applies only to DEGRADATION, never to a healthy answer', () => {
    it("'deny' does not block an UNCONFIGURED org — that is a healthy verdict, not an outage", async () => {
      const { gate, tokenSvc, failClosed } = await makeGate();
      tokenSvc.creditCheck.mockResolvedValue({ configured: false, canProceed: true, blockedBy: null, remainingCredits: '0', effectiveLimitCredits: '0' });

      await expect(gate.assertCreditsAvailable(ORG, 'deny')).resolves.toBeUndefined();
      expect(failClosed).toEqual([]);
    });

    it("'deny' does not block when a healthy token-svc grants no hold (bad peg) — the caller still falls back to the read-only gate", async () => {
      const { gate, tokenSvc, failClosed } = await makeGate();
      tokenSvc.getCreditPeg.mockResolvedValue({ creditValueMicroCents: '0' });

      await expect(gate.reserveCreditsForPlatformCost(ORG, '250', 'deny')).resolves.toEqual({ reservationId: null });
      expect(failClosed).toEqual([]);
      expect(tokenSvc.reserveCredits).not.toHaveBeenCalled();
    });

    it("'deny' does not block an unpriceable model — no round-trip is even made", async () => {
      const { gate, tokenSvc, failClosed } = await makeGate();

      await expect(gate.reserveCreditsForPlatformCost(ORG, '0', 'deny')).resolves.toEqual({ reservationId: null });
      expect(failClosed).toEqual([]);
      expect(tokenSvc.getCreditPeg).not.toHaveBeenCalled();
    });
  });

  describe('settlement ops keep failing open with no posture to choose', () => {
    it.each([
      ['credit_extend', (g: BudgetGate) => g.extendCredits(ORG, 'res-1'), 'extendCredits'],
      ['credit_consume', (g: BudgetGate) => g.consumeCredits(ORG, 'res-1'), 'consumeCredits'],
    ] as const)('%s still allows and still counts as a SETTLEMENT fail-open', async (op, invoke, method) => {
      const { gate, tokenSvc, failOpen, failClosed } = await makeGate();
      (tokenSvc as unknown as Record<string, jest.Mock>)[method].mockRejectedValue(new Error('nope'));

      await expect(invoke(gate)).resolves.toBe('unknown');

      expect(failOpen).toEqual([{ op, gate: 'settlement', reason: 'error' }]);
      expect(failClosed).toEqual([]);
    });

    /**
     * F1 (svc-09-F3 parity) — `releaseCredits` was the ONE token-svc round-trip
     * that skipped the 2s race+abort cap, so on a TCP-hung release it idled the
     * full axios default (10s) while being AWAITED in turn/diagnosis `finally`
     * cleanup. These pin that it is now capped exactly like the others:
     * counted on the SETTLEMENT side, never throwing, and — the non-vacuous part
     * — the AbortController it creates is real and is actually aborted at 2s and
     * threaded to the token-svc call, so the abort cancels the HTTP request
     * rather than only unblocking svc.
     */
    it('credit_release aborts a hung release at ~2s (reason=timeout), threading the signal to token-svc, and never throws', async () => {
      jest.useFakeTimers();
      const { gate, tokenSvc, failOpen, failClosed } = await makeGate();
      let captured: AbortSignal | undefined;
      tokenSvc.releaseCredits.mockImplementation((_org: string, _res: string, signal: AbortSignal) => {
        captured = signal;
        return new Promise(() => {}); // never settles — TCP hang
      });

      const pending = gate.releaseCredits(ORG, 'res-1');
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBeUndefined();

      // The signal is real, was passed through, and the 2s race aborted it — so
      // the underlying HTTP call is cancelled, not merely orphaned.
      expect(captured).toBeInstanceOf(AbortSignal);
      expect(captured?.aborted).toBe(true);
      expect(failOpen).toEqual([{ op: 'credit_release', gate: 'settlement', reason: 'timeout' }]);
      expect(failClosed).toEqual([]);
    });

    it('credit_release counts an error as a SETTLEMENT fail-open and never throws', async () => {
      const { gate, tokenSvc, failOpen, failClosed } = await makeGate();
      tokenSvc.releaseCredits.mockRejectedValue(new Error('nope'));

      await expect(gate.releaseCredits(ORG, 'res-1')).resolves.toBeUndefined();

      expect(failOpen).toEqual([{ op: 'credit_release', gate: 'settlement', reason: 'error' }]);
      expect(failClosed).toEqual([]);
    });

    it('a successful release counts nothing and still hands the hold back', async () => {
      const { gate, tokenSvc, failOpen, failClosed } = await makeGate();
      tokenSvc.releaseCredits.mockResolvedValue({ released: true, status: 'released' });

      await expect(gate.releaseCredits(ORG, 'res-1')).resolves.toBeUndefined();

      expect(tokenSvc.releaseCredits).toHaveBeenCalledWith(ORG, 'res-1', expect.any(AbortSignal));
      expect(failOpen).toEqual([]);
      expect(failClosed).toEqual([]);
    });
  });

  /**
   * budget-2 — the RESERVE leg's own enforcement fail-CLOSED path.
   *
   * `reserveCredits` catches a failure of the token-svc reserve round-trip and
   * routes it through `recordDegraded('credit_reserve', …, onDegraded)`, which
   * under `'deny'` THROWS `BudgetGateUnavailableException` and counts
   * op='credit_reserve' gate='enforcement' on the fail-CLOSED series. This is a
   * real production path — `reserveCreditsForPlatformCost(…, 'deny')` from the
   * assist / diagnosis platform-funded admission turns, when the peg succeeds but
   * the reserve leg times out or errors.
   *
   * It had no coverage: the CALL_SITES table above degrades the PEG leg
   * (op='credit_peg') for its two `reserveCreditsForPlatformCost` rows, and
   * `creditReservation.spec` exercises the reserve leg only under `'allow'`. So
   * the reserve leg's fail-closed throw + `credit_reserve` classification could
   * regress (op relabelled to `credit_peg`, or the throw swallowed) with every
   * suite still green. These pin it, and — the load-bearing part — the
   * platform-cost case supplies a HEALTHY peg so control actually reaches the
   * reserve leg rather than re-covering the peg leg.
   */
  describe('the credit_reserve leg degrading under deny (budget-2)', () => {
    it('reserveCredits DENIES and counts op=credit_reserve (enforcement, error) when the reserve round-trip errors', async () => {
      const { gate, tokenSvc, failClosed, failOpen } = await makeGate();
      tokenSvc.reserveCredits.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(gate.reserveCredits(ORG, '60000000', 'deny')).rejects.toBeInstanceOf(BudgetGateUnavailableException);

      // The op label is the whole point: it must be the RESERVE leg, on the
      // ENFORCEMENT (not settlement) side of the fail-CLOSED counter.
      expect(failClosed).toEqual([{ op: 'credit_reserve', gate: 'enforcement', reason: 'error' }]);
      expect(failOpen).toEqual([]);
    });

    it('reserveCredits DENIES on a TIMEOUT of the reserve round-trip too (reason=timeout)', async () => {
      jest.useFakeTimers();
      const { gate, tokenSvc, failClosed } = await makeGate();
      tokenSvc.reserveCredits.mockReturnValue(new Promise(() => {})); // never settles

      const pending = gate.reserveCredits(ORG, '60000000', 'deny');
      const assertion = expect(pending).rejects.toBeInstanceOf(BudgetGateUnavailableException);
      await jest.advanceTimersByTimeAsync(2_000);
      await assertion;

      expect(failClosed).toEqual([{ op: 'credit_reserve', gate: 'enforcement', reason: 'timeout' }]);
    });

    it('reserveCreditsForPlatformCost — peg SUCCEEDS, reserve fails — is classified as credit_reserve, NOT credit_peg', async () => {
      const { gate, tokenSvc, failClosed, failOpen } = await makeGate();
      // A HEALTHY peg, so control passes the peg leg and actually reaches the
      // reserve leg — this is what makes the test cover the RESERVE gap rather
      // than re-covering the peg degradation the CALL_SITES rows already assert.
      tokenSvc.getCreditPeg.mockResolvedValue({ creditValueMicroCents: '1000000' });
      tokenSvc.reserveCredits.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(gate.reserveCreditsForPlatformCost(ORG, '250', 'deny')).rejects.toBeInstanceOf(BudgetGateUnavailableException);

      // Both legs ran; the degradation is the reserve leg's, not the peg's.
      expect(tokenSvc.getCreditPeg).toHaveBeenCalled();
      expect(tokenSvc.reserveCredits).toHaveBeenCalled();
      expect(failClosed).toEqual([{ op: 'credit_reserve', gate: 'enforcement', reason: 'error' }]);
      expect(failOpen).toEqual([]);
    });
  });

  /**
   * NEGATIVE CONTROL.
   *
   * The call is deliberately made through an ERASED signature rather than the
   * real one. That is load-bearing, not sloppiness: it lets this exact test be
   * executed against PRE-fix source, where the extra argument is silently
   * ignored at runtime and the gate resolves instead of throwing. A test written
   * against the post-fix signature would fail to COMPILE on pre-fix source,
   * which proves only that the signature moved — not that the behaviour did.
   *
   * Verified red before the fix:
   *   ● DENIES an admission caller when token-svc is unreachable
   *     expect(received).rejects.toBeInstanceOf()
   *     Received promise resolved instead of rejected
   *     Resolved to value: undefined
   *
   * Keep the cast. It is what makes this control re-runnable against any future
   * revert of the behaviour.
   */
  describe('negative control', () => {
    type ErasedGate = { assertCreditsAvailable(orgId: string, onDegraded: string): Promise<void> };

    it('DENIES an admission caller when token-svc is unreachable (pre-fix: resolves)', async () => {
      const { gate, tokenSvc } = await makeGate();
      tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect((gate as unknown as ErasedGate).assertCreditsAvailable(ORG, 'deny')).rejects.toBeInstanceOf(BudgetGateUnavailableException);
    });
  });

  /**
   * COMPILE-TIME PROOF that `onDegraded` is required.
   *
   * This is the mechanism the whole ruling rests on: with no default, the
   * compiler forces every author of a new call site to state whether their site
   * is admission or mid-work. Without this pin, somebody adds
   * `onDegraded: DegradedPosture = 'allow'` in six months, every existing call
   * site keeps compiling, and the platform-wide fail-open quietly returns.
   *
   * HOW IT FAILS: `npm test` runs `tsc -p tsconfig.test.json --noEmit` over this
   * file BEFORE jest. If the argument ever becomes optional or gains a default,
   * each `@ts-expect-error` below stops suppressing anything and tsc raises
   * TS2578 "Unused '@ts-expect-error' directive" — a hard, un-ignorable failure
   * of the type-gate. The assertions are therefore in the type system; the
   * runtime `expect` is only here so jest reports the block as a test.
   */
  describe('onDegraded is REQUIRED (type-level)', () => {
    it('omitting it does not compile', () => {
      const g = null as unknown as BudgetGate;
      const proofs = [
        // @ts-expect-error onDegraded is required — no default, by design (ruling #18)
        () => g.creditVerdict(ORG),
        // @ts-expect-error onDegraded is required — no default, by design (ruling #18)
        () => g.assertCreditsAvailable(ORG),
        // @ts-expect-error onDegraded is required — no default, by design (ruling #18)
        () => g.reserveCredits(ORG, '1000'),
        // @ts-expect-error onDegraded is required — no default, by design (ruling #18)
        () => g.reserveCreditsForPlatformCost(ORG, '250'),
      ];
      expect(proofs).toHaveLength(4);
    });

    it('an idempotency key cannot be transposed into the posture slot', () => {
      const g = null as unknown as BudgetGate;
      const proofs = [
        // @ts-expect-error a key string is not assignable to 'allow' | 'deny' — transposition is a compile error, not a silent posture flip
        () => g.reserveCredits(ORG, '1000', 'idem-key-42'),
        // @ts-expect-error same for the platform-cost bridge
        () => g.reserveCreditsForPlatformCost(ORG, '250', 'idem-key-42'),
      ];
      expect(proofs).toHaveLength(2);
    });

    it('rejects any posture value outside the union', () => {
      const g = null as unknown as BudgetGate;
      // @ts-expect-error 'maybe' is not a posture — the union is closed so a typo cannot become a third behaviour
      const proof = () => g.assertCreditsAvailable(ORG, 'maybe');
      expect(typeof proof).toBe('function');
    });
  });
});
