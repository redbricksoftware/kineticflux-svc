import { InputTypeENUM } from '@kineticflux/shared-dto';

/**
 * Per-input-type wire-compatibility table for the per-input-handle-override
 * pattern (langflow-style). DATA outputs default to handleType 'json' so they
 * are wirable into compatible inputs; the runtime coerces (see runner
 * gatherInputsForVertex).
 *
 * SINGLE SOURCE OF TRUTH for svc — imported by BOTH the final persist
 * validator (`flowGraph.validator.ts` → validateEdges) AND the assist
 * build-time checks (`assist/tools/mutation/handle-compat.ts`, used by
 * `add_edge` + `generate_flow`). Keeping these two in lockstep is the whole
 * point: when they diverged, the assist tools accepted a wire (empty `accepts`
 * was treated as "lenient/allow") that the persist validator then rejected as
 * HANDLE_TYPE_MISMATCH — aborting the build with no chance for the model to
 * self-correct. See `data-mapper.config` (DATA_MAPPER_CONFIG): it is configured
 * via the mapping modal / set_field_value, never wired.
 *
 * Returns an empty array for the non-wirable input types
 * (TABLE / TAB / DATA_MAPPER_CONFIG / JSON_SCHEMA / CONNECTOR_INSTANCE) so any
 * edge into them is rejected. SECRET / SECRET_FILE and `noHandle` inputs are
 * handled separately by the callers (they are non-wirable for a different
 * reason). HANDLE inputs use their own declared `accepts` and never call this.
 *
 * Mirrors web/src/pages/FlowsCanvasPage/handle-compat.ts — keep the two in sync
 * (separate package, cannot share the symbol directly).
 */
/**
 * Wire types that are plain JSON scalar values. An input that accepts 'json'
 * (meaning: any JSON value) also accepts these — schema-derived scalar outputs
 * (runner manifestOf types `z.number()` DATA outputs as 'number', wiring audit
 * 2026-07-16 W5) must stay wirable into json-accepting HANDLE inputs (filter,
 * data-mapper, merge…). Runtime handle types (LlmClient, Tool[], RunError,
 * file…) are deliberately NOT json-subtypes.
 * Mirrors web/src/pages/FlowsCanvasPage/handle-compat.ts — keep in sync.
 */
const JSON_SCALAR_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'boolean']);

/**
 * True when an output of wire type `sourceType` may feed an input whose
 * effective accepts list is `accepts`: exact membership, or the scalar⊂json
 * rule above. Use this everywhere instead of raw `accepts.includes(...)` —
 * imported by BOTH the persist validator (validateEdges) and the assist
 * mutation tools so they can never disagree.
 */
export function wireTypeSatisfies(sourceType: string, accepts: readonly string[]): boolean {
  return accepts.includes(sourceType) || (accepts.includes('json') && JSON_SCALAR_TYPES.has(sourceType));
}

export function effectiveAcceptsForNonHandleInput(inputType: InputTypeENUM | string): string[] {
  // inputType is intentionally InputTypeENUM | string (callers may pass a raw wire
  // value); the switch below compares by string value regardless, so this cast is
  // a type-only widening — not a behavior change — to satisfy strict enum-comparison.
  switch (inputType as InputTypeENUM) {
    // 'RunError' on STRING/MULTILINE/DATA matches web handle-compat.ts and the
    // error-edge spec (2026-05-24): an error payload is wirable into any
    // stringifiable sink (e.g. a Slack message text), not just error-handler's
    // typed HANDLE input. Before this the two tables had drifted — canvas
    // allowed the wire, save 422'd HANDLE_TYPE_MISMATCH (audit W2).
    case InputTypeENUM.STRING:
    case InputTypeENUM.MULTILINE_STRING:
      return ['string', 'json', 'number', 'boolean', 'RunError'];
    case InputTypeENUM.INTEGER:
      return ['number', 'string'];
    case InputTypeENUM.BOOLEAN:
      return ['boolean', 'string'];
    case InputTypeENUM.DROPDOWN:
    case InputTypeENUM.MULTISELECT:
      return ['string', 'json'];
    case InputTypeENUM.DATA:
      return ['json', 'string', 'number', 'boolean', 'RunError'];
    default:
      return [];
  }
}
