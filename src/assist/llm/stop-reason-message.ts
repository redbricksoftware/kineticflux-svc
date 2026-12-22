import type { LlmStopReason } from './types.js';

/** What the user is told when a response did not end normally. `code` is stable, so a client can translate it. */
const MESSAGES: Record<Exclude<LlmStopReason, 'complete'>, string> = {
  max_tokens: 'The model reached its output limit before it finished, so its last step was not carried out. Try a smaller request, or ask it to continue.',
  refusal: 'The model declined this request, so nothing was carried out. Rephrase it, or choose another model in the Assist settings.',
  schema_enforcement_failed: 'The model returned a malformed answer, so nothing was carried out. Try again.',
};

export function stopReasonError(reason: Exclude<LlmStopReason, 'complete'>): { code: string; message: string } {
  return { code: `llm_${reason}`, message: MESSAGES[reason] };
}
