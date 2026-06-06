import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';
import { applySetField } from '../mutation/apply-set-field.js';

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

function describeChange(c: z.infer<typeof SetFieldChange>): string {
  const v = typeof c.value === 'object' && c.value !== null && 'variableName' in c.value ? `{${(c.value as { variableName: string }).variableName}}` : JSON.stringify(c.value);
  return `Set ${c.fieldName} on ${c.vertexId} to ${v}`;
}

export const proposeFlowFixTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.PROPOSE_FLOW_FIX,
  description:
    'Propose one or more edits to fix a failing flow. The changes are applied to the working flow ONLY after the user approves the confirmation card. Use the smallest set of changes that addresses the run error. fieldName is the snake_case manifest input name. For SECRET fields, never put a raw secret here — capture it via request_user_input first and pass the returned { variableName } reference.',
  inputSchema,
  outputSchema,
  surface: 'flow',
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  consequence: 'confirm',
  confirmationSummary: (a) => ({
    title: a.changes.length === 1 ? 'Apply 1 fix' : `Apply ${a.changes.length} fixes`,
    detail: `${a.rationale} — ${a.changes.map(describeChange).join('; ')}`,
  }),
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      let applied = 0;
      for (const c of args.changes) {
        applySetField(ctx.workingFlowData, ctx.services.components, { vertexId: c.vertexId, fieldName: c.fieldName, value: c.value });
        applied++;
      }
      return { applied };
    }),
};
