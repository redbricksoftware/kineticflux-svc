import type { CreditLimitStateService } from '../src/token-svc/services/creditLimitState.service.js';

/** The credit limits as svc knows them of an organization that it never learned about: they count as on. */
export function limitsUnknown(): CreditLimitStateService {
  return { remember: jest.fn().mockResolvedValue(undefined), learn: jest.fn().mockResolvedValue(undefined), areOff: jest.fn().mockResolvedValue(false) } as unknown as CreditLimitStateService;
}
