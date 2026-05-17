import { z } from 'zod';
import { AssistToolNameENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistToolDefinition, AssistToolDeferredResult } from '../types';

// The "output" of request_user_input is the deferred result object. The form
// submission values are fed back as the next user turn (not as a direct tool
// return value), so the output schema captures the in-flight deferral shape.
const Output = z.object({
  __deferred: z.literal(true),
  callId: z.string().uuid(),
  reason: z.literal('awaiting-form-submission'),
});

const Field = z.discriminatedUnion('kind', [
  z.object({
    name: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('text'),
    required: z.boolean().optional(),
  }),
  z.object({
    name: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('secret'),
    required: z.boolean().optional(),
  }),
  z.object({
    name: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('select'),
    required: z.boolean().optional(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).min(1),
  }),
]);

const Input = z
  .object({
    title: z.string().optional(),
    description: z.string().optional(),
    submitLabel: z.string().optional(),
    fields: z.array(Field).min(1).max(10),
  })
  .strict();

export const requestUserInputTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.REQUEST_USER_INPUT,
  description:
    'Render an inline form in the chat to collect structured input from the user. Use for any deterministic value (IDs, file paths) AND for secrets (kind: "secret"). ' +
    'Secret-kind fields will be encrypted at rest; you will only ever receive a variable name back, never the raw value. ' +
    'NEVER ask for secret values in plain chat text. NEVER echo a secret value in your replies. ' +
    "After the user submits, you will resume with the form values as this tool's result. Then call set_field_value with the appropriate variable names. " +
    "NOTE: kind: 'connectorInstance' is RESERVED for a future connector-instance picker form (task 1.20). It is not yet functional — use list_connector_instances + create_connector_instance instead.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    const callId = uuidv7();
    ctx.emit({
      type: 'form-prompt',
      messageId: ctx.messageId,
      callId,
      form: {
        title: args.title,
        description: args.description,
        submitLabel: args.submitLabel,
        fields: args.fields,
      },
    });
    return { __deferred: true, callId, reason: 'awaiting-form-submission' };
  },
};
