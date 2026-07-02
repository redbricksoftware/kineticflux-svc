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
 * Mirrors web/src/pages/FlowsCanvasPage/canvasHelpers.ts — keep the two in sync
 * (separate package, cannot share the symbol directly).
 */
export function effectiveAcceptsForNonHandleInput(inputType: InputTypeENUM | string): string[] {
  // inputType is intentionally InputTypeENUM | string (callers may pass a raw wire
  // value); the switch below compares by string value regardless, so this cast is
  // a type-only widening — not a behavior change — to satisfy strict enum-comparison.
  switch (inputType as InputTypeENUM) {
    case InputTypeENUM.STRING:
    case InputTypeENUM.MULTILINE_STRING:
      return ['string', 'json', 'number', 'boolean'];
    case InputTypeENUM.INTEGER:
      return ['number', 'string'];
    case InputTypeENUM.BOOLEAN:
      return ['boolean', 'string'];
    case InputTypeENUM.DROPDOWN:
    case InputTypeENUM.MULTISELECT:
      return ['string', 'json'];
    case InputTypeENUM.DATA:
      return ['json', 'string', 'number', 'boolean'];
    default:
      return [];
  }
}
