import type { LlmCompleteRequest } from '../../assist/llm/types.js';
import type { DiagnosisContext } from './diagnosisContext.util.js';

/**
 * AUTODIAG task 4 — versioned diagnosis system prompt (v1). Bump the constant
 * name (`DIAGNOSIS_PROMPT_V2`, …) rather than editing this text if the contract
 * changes, so a persisted diagnosis can be traced to the prompt that produced it.
 *
 * The model must open with a single heading-less summary line (persisted as
 * `FlowDiagnosis.summary`) and then the three fixed sections below (persisted,
 * with the summary line, as `FlowDiagnosis.markdown`).
 */
export const DIAGNOSIS_PROMPT_V1 = [
  'You are Assist, diagnosing a failed automation-flow run for its owner.',
  "You receive the flow's graph summary, the failed run's error, the failing steps' errors and I/O shapes, and notes about what each component does.",
  'Respond in markdown with EXACTLY these sections:',
  'Line 1: a single-sentence plain-language summary of the root cause (no heading).',
  '## Root cause',
  '## Failing step',
  'Name the failing step by its label from the graph summary.',
  '## Suggested fix',
  "Concrete, actionable instructions referencing the flow's actual step labels and fields. If configuration values are wrong, say which field on which step. Do not invent steps that are not in the graph. Do not include secrets.",
].join('\n');

/** Output cap for a diagnosis turn: a few short paragraphs, plus the reasoning that leads to them. */
export const DIAGNOSIS_MAX_OUTPUT_TOKENS = 8192;

/**
 * Build the non-streaming LLM request parts for a diagnosis turn: the versioned
 * system prompt (with the caller-decided cache hint — false for Ollama, which
 * ignores Anthropic ephemeral cache_control) and a single user message carrying
 * the JSON-serialized, already-sanitized {@link DiagnosisContext}. The caller
 * adds `modelId` to complete the `LlmCompleteRequest`.
 */
// `Required<…>` because `LlmCompleteRequest.system` is optional but a diagnosis
// turn ALWAYS carries the versioned system prompt — callers must not have to
// null-check it.
export function buildDiagnosisMessages(context: DiagnosisContext, cacheable: boolean): Required<Pick<LlmCompleteRequest, 'system' | 'messages' | 'maxOutputTokens' | 'effort'>> {
  return {
    system: { text: DIAGNOSIS_PROMPT_V1, cacheable },
    messages: [{ role: 'user', content: [{ kind: 'text', text: JSON.stringify(context) }] }],
    maxOutputTokens: DIAGNOSIS_MAX_OUTPUT_TOKENS,
    effort: 'medium',
  };
}
