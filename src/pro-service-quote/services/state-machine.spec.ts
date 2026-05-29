import { QuoteStatusENUM } from '@kineticflux/shared-dto';
import { assertValidTransition, IllegalTransitionError } from './state-machine.js';

describe('assertValidTransition', () => {
  it('allows OPEN -> IN_PROGRESS', () => {
    expect(() => assertValidTransition(QuoteStatusENUM.OPEN, QuoteStatusENUM.IN_PROGRESS)).not.toThrow();
  });
  it('allows OPEN -> CLOSED', () => {
    expect(() => assertValidTransition(QuoteStatusENUM.OPEN, QuoteStatusENUM.CLOSED)).not.toThrow();
  });
  it('allows IN_PROGRESS -> CLOSED', () => {
    expect(() => assertValidTransition(QuoteStatusENUM.IN_PROGRESS, QuoteStatusENUM.CLOSED)).not.toThrow();
  });
  it('rejects CLOSED -> OPEN', () => {
    expect(() => assertValidTransition(QuoteStatusENUM.CLOSED, QuoteStatusENUM.OPEN)).toThrow(IllegalTransitionError);
  });
  it('rejects IN_PROGRESS -> OPEN', () => {
    expect(() => assertValidTransition(QuoteStatusENUM.IN_PROGRESS, QuoteStatusENUM.OPEN)).toThrow(IllegalTransitionError);
  });
  it('rejects same-state transitions (caller should pre-filter)', () => {
    expect(() => assertValidTransition(QuoteStatusENUM.OPEN, QuoteStatusENUM.OPEN)).toThrow(IllegalTransitionError);
  });
});
