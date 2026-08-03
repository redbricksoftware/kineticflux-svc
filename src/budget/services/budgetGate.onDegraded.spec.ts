import { Test, TestingModule } from '@nestjs/testing';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { BudgetGateUnavailableException } from '../exceptions/budgetGateUnavailable.exception.js';
import { BudgetGate } from './budgetGate.service.js';

/**
 * NEGATIVE CONTROL for SVC-SEC-054 ruling #18.
 *
 * The call is deliberately made through an erased signature rather than the
 * real one. That is load-bearing, not sloppiness: it lets this exact test be
 * executed against PRE-fix source, where the extra argument is silently ignored
 * at runtime and the gate resolves instead of throwing. A test written against
 * the post-fix signature would fail to COMPILE on pre-fix source, which proves
 * only that the signature changed — not that the behaviour did.
 *
 * Keep the cast. It is what makes this control re-runnable against any future
 * revert of the behaviour.
 */
type ErasedGate = { assertCreditsAvailable(orgId: string, onDegraded: string): Promise<void> };

describe('BudgetGate onDegraded — negative control (SVC-SEC-054)', () => {
  let gate: BudgetGate;
  let tokenSvc: { creditCheck: jest.Mock; reserveCredits: jest.Mock; getCreditPeg: jest.Mock; extendCredits: jest.Mock; consumeCredits: jest.Mock; releaseCredits: jest.Mock };

  beforeEach(async () => {
    tokenSvc = {
      creditCheck: jest.fn(),
      reserveCredits: jest.fn(),
      getCreditPeg: jest.fn(),
      extendCredits: jest.fn(),
      consumeCredits: jest.fn(),
      releaseCredits: jest.fn(),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [BudgetGate, { provide: TokenSvcClientService, useValue: tokenSvc }],
    }).compile();
    gate = moduleRef.get(BudgetGate);
  });

  it('DENIES an admission caller when token-svc is unreachable (pre-fix: allows)', async () => {
    tokenSvc.creditCheck.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect((gate as unknown as ErasedGate).assertCreditsAvailable('org-1', 'deny')).rejects.toBeInstanceOf(BudgetGateUnavailableException);
  });
});
