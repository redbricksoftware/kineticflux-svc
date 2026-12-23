import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { FixChange } from '@kineticflux/shared-dto';
import type { AssistToolDefinition, AssistToolWorkingFlowData } from '../types.js';
import { applySetField, secretIdsIn } from '../mutation/apply-set-field.js';
import { hideSecretsInToolArgs } from '../mutation/config-secrets.js';
import { redactSecretsFromText } from '../mutation/secret-pattern-detector.js';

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
  const v = typeof c.value === 'object' && c.value !== null && 'variableName' in c.value ? `{${(c.value as { variableName: string }).variableName}}` : JSON.stringify(c.value);
  return `Set ${redactSecretsFromText(c.fieldName)} on ${redactSecretsFromText(c.vertexId)} to ${v}`;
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
  confirmationSummary: (a, ctx) => ({
    title: a.changes.length === 1 ? 'Apply 1 fix' : `Apply ${a.changes.length} fixes`,
    // SVC-SEC-149: the card is sent and saved BEFORE the handler runs, whose check comes too
    // late for it. Each value is judged by the input it is meant for, as the handler does, so
    // that the user can read an ordinary value before approving it.
    detail: `${redactSecretsFromText(a.rationale)} — ${(hideSecretsInToolArgs(AssistToolNameENUM.PROPOSE_FLOW_FIX, a, ctx.workingFlowData, ctx.services.components) as typeof a).changes.map(describeChange).join('; ')}`,
  }),
  handler: async (args, ctx) => {
    const secretIds = await secretIdsIn(
      args.changes.map((c) => c.value),
      ctx,
    );
    // Apply atomically: validate + apply every change against a deep clone first, so a
    // mid-batch failure (unknown vertex/field, type mismatch, secret-shaped value) can't
    // leave a partial, unapproved mutation on the working flow. Commit the validated
    // graph back only when ALL changes succeed.
    const draft = JSON.parse(JSON.stringify(ctx.workingFlowData)) as AssistToolWorkingFlowData;
    for (const c of args.changes) {
      applySetField(draft, ctx.services.components, { vertexId: c.vertexId, fieldName: c.fieldName, value: c.value }, secretIds);
    }
    ctx.workingFlowData!.nodes = draft.nodes;
    ctx.workingFlowData!.edges = draft.edges;
    return { applied: args.changes.length };
  },
};
