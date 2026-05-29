import { QuoteStatusENUM } from '@kineticflux/shared-dto';
import { IllegalTransitionError } from '../errors.js';

const ALLOWED: Record<QuoteStatusENUM, QuoteStatusENUM[]> = {
  [QuoteStatusENUM.OPEN]: [QuoteStatusENUM.IN_PROGRESS, QuoteStatusENUM.CLOSED],
  [QuoteStatusENUM.IN_PROGRESS]: [QuoteStatusENUM.CLOSED],
  [QuoteStatusENUM.CLOSED]: [],
};

export { IllegalTransitionError };

export function assertValidTransition(from: QuoteStatusENUM, to: QuoteStatusENUM): void {
  if (!ALLOWED[from].includes(to)) {
    throw new IllegalTransitionError(`illegal_transition: ${from} -> ${to}`);
  }
}
