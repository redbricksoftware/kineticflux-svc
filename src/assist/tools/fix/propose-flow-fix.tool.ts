import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { FixChange } from '@kineticflux/shared-dto';
import type { AssistToolDefinition, AssistToolWorkingFlowData } from '../types.js';
import { applySetField } from '../mutation/apply-set-field.js';
import { redactSecretsDeep, redactSecretsFromText } from '../mutation/secret-pattern-detector.js';

const SetFieldChange = z.object({
  kind: z.literal('set_field'),
  vertexId: z.string().min(1),
  fieldName: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.object({ variableName: z.string().min(1) }).strict(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
});
// Discriminated union — extensible to add_node/add_edge/remove_* later. v1: set_field only.
const FixChangeSchema = z.discriminatedUnion('kind', [SetFieldChange]);

const inputSchema = z.object({
  rationale: z.string().min(1).max(2_000),
  changes: z.array(FixChangeSchema).min(1).max(10),
});
const outputSchema = z.object({ applied: z.number().int() });

// Param typed as the shared-dto contract (not the local zod inference) so the wire
// contract and the runtime schema can't silently drift — a mismatch fails the build here.
function describeChange(c: FixChange): string {
  // SVC-SEC-149: the confirmation card is SSE-emitted + persisted verbatim BEFORE the
  // handler runs, so applySetField's secret-shaped rejection never gets a chance to fire.
  // Redact the value deeply before stringifying it into the card so a secret-shaped
  // SetFieldChange.value can't land in the browser stream or the conversation DB. A
  // { variableName } reference survives (its value is a KF_VAR_* ref, exempt from
  // looksLikeSecret), so the human-legible `{KF_VAR_…}` rendering is preserved.
  const redacted = redactSecretsDeep(c.value) as FixChange['value'];
  const v = typeof redacted === 'object' && redacted !== null && 'variableName' in redacted ? `{${(redacted as { variableName: string }).variableName}}` : JSON.stringify(redacted);
  return `Set ${c.fieldName} on ${c.vertexId} to ${v}`;
}

export const proposeFlowFixTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.PROPOSE_FLOW_FIX,
  description:
    'Propose one or more edits to fix a failing flow. The changes are applied to the working flow ONLY after the user approves the confirmation card. Use the smallest set of changes that addresses the run error. fieldName is the snake_case manifest input name. For SECRET fields, never put a raw secret here — capture it via request_user_input first and pass the returned { variableName } reference.',
  inputSchema,
  outputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  consequence: 'confirm',
  confirmationSummary: (a) => ({
    title: a.changes.length === 1 ? 'Apply 1 fix' : `Apply ${a.changes.length} fixes`,
    // SVC-SEC-149: scrub any secret-shaped substring the model may have laundered into
    // the free-text rationale as well (redactSecretsFromText isolates the secret core
    // from surrounding prose/punctuation). Belt-and-suspenders with describeChange's
    // per-value redaction above.
    detail: redactSecretsFromText(`${a.rationale} — ${a.changes.map(describeChange).join('; ')}`),
  }),
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      // Apply atomically: validate + apply every change against a deep clone first, so a
      // mid-batch failure (unknown vertex/field, type mismatch, secret-shaped value) can't
      // leave a partial, unapproved mutation on the working flow. Commit the validated
      // graph back only when ALL changes succeed.
      const draft = JSON.parse(JSON.stringify(ctx.workingFlowData)) as AssistToolWorkingFlowData;
      for (const c of args.changes) {
        applySetField(draft, ctx.services.components, { vertexId: c.vertexId, fieldName: c.fieldName, value: c.value });
      }
      ctx.workingFlowData!.nodes = draft.nodes;
      ctx.workingFlowData!.edges = draft.edges;
      return { applied: args.changes.length };
    }),
};
