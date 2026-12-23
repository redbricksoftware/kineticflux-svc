import { z } from 'zod';
import { flowInterfaceInputsToZod } from '@kineticflux/shared-dto/utils/flowIoToZod';
import type { McpFlowIneligibilityReason } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { cleanAndCut } from '../../shared/cleanAndCut.js';

/**
 * Max chars of a derivation error echoed into an API response / admin surface.
 * The message embeds the flow author's own field name and the raw declared
 * `type` (`normalizeFlowIoType` passes strings through verbatim — it documents
 * that callers own truncation), so it is user-supplied text on an unbounded
 * jsonb column.
 */
const MAX_DETAIL_LEN = 200;

export type FlowInputSchemaDerivation = { ok: true; zod: ReturnType<typeof flowInterfaceInputsToZod>; jsonSchema: Record<string, unknown> } | { ok: false; detail: string };

/**
 * THE schema-derivability predicate for a flow's stamped input interface.
 *
 * A stamped `flowInterface` is data at rest: it was validated by
 * `computeFlowInterface` under the vocabulary in force ON THE DAY IT WAS
 * SAVED. When that vocabulary later tightens (FLOWIO-TYPES made an
 * out-of-vocabulary field `type` throw instead of degrading to `z.unknown()`),
 * previously-valid rows stop deriving. Nothing re-validates them, so the only
 * way anyone learns is at the point of use.
 *
 * Both derivation stages live here on purpose. Callers that need only the Zod
 * schema still pay for `toJSONSchema`, so "derivable" means the same thing to
 * every caller — a flow can never be judged usable by one code path and
 * silently unusable by another. That equivalence is the whole point of the
 * function; splitting the stages would reintroduce exactly the disagreement it
 * exists to prevent.
 *
 * Never throws. Callers turn `ok: false` into their own explicit outcome
 * (an ineligibility reason, a skip reason, an admin row) — never a 500 and
 * never a silent omission.
 */
export function deriveFlowInputSchema(iface: Pick<FlowInterfaceDTO, 'inputs'>): FlowInputSchemaDerivation {
  const inputs = iface.inputs ?? [];
  try {
    const schema = flowInterfaceInputsToZod(inputs);
    const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7' });
    applyTruthfulOptionality(jsonSchema, inputs);
    return { ok: true, zod: schema, jsonSchema };
  } catch (err) {
    return { ok: false, detail: cleanAndCut((err as Error).message, MAX_DETAIL_LEN) };
  }
}

/**
 * Q3 (FLOWIO-TYPES-FU): rewrite `required`/`default` from the flow interface's
 * OWN flags, because the JSON Schema describes what a CALLER must supply — not
 * the parsed shape zod reports.
 *
 * zod's `required` reflects the POST-parse shape in either io mode: a field
 * with a default is always present after parsing (`.prefault()`, see
 * `flowIoFieldToZod`), so zod marks it required and drops the default —
 * untruthful for a schema whose reader may legitimately omit it. `io: 'input'`
 * does not fix it either: every STRING/NUMBER/BOOLEAN field is wrapped in
 * `z.preprocess()` for coercion, and zod treats a preprocess's `optin` as
 * unconditionally optional, which swallows the genuinely-required fields too
 * (verified: an all-preprocessed shape loses its entire `required` array).
 *
 * A field is required iff `required === true` AND it has no default — a default
 * always makes omission safe regardless of the flag, since `.prefault()` never
 * fails on an absent value.
 */
function applyTruthfulOptionality(jsonSchema: Record<string, unknown>, inputs: FlowInterfaceDTO['inputs']): void {
  const properties = jsonSchema.properties as Record<string, Record<string, unknown>> | undefined;
  const requiredNames: string[] = [];
  for (const f of inputs) {
    if (f.default !== undefined) {
      if (properties?.[f.name]) properties[f.name].default = f.default;
    } else if (f.required) {
      requiredNames.push(f.name);
    }
  }
  if (requiredNames.length > 0) jsonSchema.required = requiredNames;
  else delete jsonSchema.required;
}

export type FlowToolEligibility = { eligible: true; publishedVersionId: string; iface: FlowInterfaceDTO; inputSchema: Record<string, unknown> } | { eligible: false; reason: McpFlowIneligibilityReason; detail?: string };

/**
 * THE predicate for "can this flow be exposed as an MCP tool", shared by the
 * eligibility read (`GET /:id/eligible-flows`), the 422 on an INCLUDE
 * assignment, and the toolset builder.
 *
 * Before this existed the first two answered "published + callable" while the
 * builder additionally required a derivable input schema, so a flow could be
 * reported eligible, accepted for assignment with a 200, and then be missing
 * from `tools/list` with only a server-side log line to say why. Every caller
 * now runs this one function, so an underivable schema is an explicit
 * `SCHEMA_UNDERIVABLE` verdict everywhere instead of a silent omission in one
 * place.
 *
 * `version` is the flow's PUBLISHED `FlowVersion` (or undefined when the
 * caller's batch read did not find it) — resolving it is the caller's job
 * because the read shape differs (batched `In(...)` map vs single `findOne`).
 */
export function evaluateFlowToolEligibility(flow: { publishedVersionId: string | null; isActive: boolean }, version: { flowInterface?: FlowInterfaceDTO | null } | undefined | null): FlowToolEligibility {
  const publishedVersionId = flow.publishedVersionId;
  if (!publishedVersionId) return { eligible: false, reason: 'NOT_PUBLISHED' };
  // Every run of it is refused, so it is no tool until it is switched on again (svc-064-01).
  if (!flow.isActive) return { eligible: false, reason: 'FLOW_DISABLED' };

  const iface = version?.flowInterface;
  if (!version || !iface || iface.callable !== true) return { eligible: false, reason: 'NOT_CALLABLE' };

  const derived = deriveFlowInputSchema(iface);
  if (!derived.ok) return { eligible: false, reason: 'SCHEMA_UNDERIVABLE', detail: derived.detail };

  return { eligible: true, publishedVersionId, iface, inputSchema: derived.jsonSchema };
}
