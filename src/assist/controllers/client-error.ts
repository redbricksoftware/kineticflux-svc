import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { ASSIST_STREAM_STALLED_CODE } from '../services/assist.service.js';
import { TURN_IN_PROGRESS_CODE, TURN_IN_PROGRESS_MESSAGE } from '../services/assist-turn-lock.service.js';

const GENERIC = 'An error occurred. Please try again.';

/**
 * The codes of the public Assist protocol, with the text for the person. Everything else becomes
 * 'dispatch_error', so that raw internal codes and texts, which can come from a provider, stay in
 * the server log (svc-03-F6 / svc-04-F7).
 */
const CLIENT_SAFE: ReadonlyMap<string, string> = new Map([
  ['flow_graph_invalid', GENERIC],
  ['assist_disabled', 'The assistant is switched off for this organization. An administrator can switch it on in the assistant settings.'],
  ['assist_platform_not_configured', 'The assistant is not available at the moment, because it is not set up on this server. Please contact support.'],
  ['assist_org_not_configured', 'The assistant is not set up for this organization yet. An administrator can choose a model and add a key in the assistant settings.'],
  ['autonomy_cap_reached', GENERIC],
  ['budget_exceeded', GENERIC],
  ['rate_limited', GENERIC],
  ['tool_permission_denied', GENERIC],
  ['already_answered', GENERIC],
  [TURN_IN_PROGRESS_CODE, TURN_IN_PROGRESS_MESSAGE],
  [ASSIST_STREAM_STALLED_CODE, GENERIC],
]);

/** What the browser is told when a turn ended with an exception. */
export function clientErrorOf(e: unknown): { code: string; message: string } {
  const response = (e as { response?: { code?: string; message?: string; errors?: unknown } } | null)?.response;
  // The budget gate writes these texts for the person.
  if ((e instanceof BudgetExceededException || e instanceof BudgetGateUnavailableException) && response?.code) return { code: response.code, message: response.message ?? GENERIC };
  const code = response?.code ?? (e as { code?: string } | null)?.code ?? '';
  if (code === 'flow_graph_invalid' && response?.errors !== undefined) return { code, message: 'Flow graph invalid: see errors.' };
  const message = CLIENT_SAFE.get(code);
  return message === undefined ? { code: 'dispatch_error', message: GENERIC } : { code, message };
}
