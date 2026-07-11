import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

// The "output" of request_user_input is the deferred result object. The form
// submission values are fed back as the next user turn (not as a direct tool
// return value), so the output schema captures the in-flight deferral shape.
const Output = z.object({
  __deferred: z.literal(true),
  callId: z.string().uuid(),
  reason: z.literal('awaiting-form-submission'),
});

// SB-6: field names are used as JSONB object keys in a parameterized SQL
// expression and as lookup keys in the descriptor.  Constrain to a safe
// identifier charset that excludes SQL/JSON metacharacters (' " \ ; ( )).
// Alphanumerics, space, underscore, and hyphen cover all legitimate LLM-
// generated field names (e.g. "apiKey", "client_id", "API Secret").
const FIELD_NAME_SCHEMA = z.string().regex(/^[A-Za-z0-9 _-]{1,64}$/, 'field name must be 1–64 characters: letters, digits, space, underscore, or hyphen');

const Field = z.discriminatedUnion('kind', [
  z.object({
    name: FIELD_NAME_SCHEMA,
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('text'),
    required: z.boolean().optional(),
  }),
  z.object({
    name: FIELD_NAME_SCHEMA,
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('secret'),
    required: z.boolean().optional(),
  }),
  z.object({
    name: FIELD_NAME_SCHEMA,
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('select'),
    required: z.boolean().optional(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).min(1),
  }),
  z.object({
    name: FIELD_NAME_SCHEMA,
    label: z.string().min(1),
    description: z.string().optional(),
    kind: z.literal('connectorInstance'),
    // Vendor slug the picker filters by, e.g. 's3', 'sftp', 'slack'. The
    // form-prompt UI fetches the org's ConnectorInstance rows and presents
    // only those whose connectorVendor matches.
    vendor: z.string().min(1),
    required: z.boolean().optional(),
  }),
]);

const Input = z
  .object({
    title: z.string().optional(),
    description: z.string().optional(),
    submitLabel: z.string().optional(),
    // Connector vendor slug when this form collects connector credentials.
    // Threaded into the form-prompt descriptor so the client can render the
    // vendor's credential setup-guide link (helpUrl). Never model-visible output.
    vendor: z.string().min(1).optional(),
    fields: z.array(Field).min(1).max(10),
  })
  .strict();

export const requestUserInputTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.REQUEST_USER_INPUT,
  description:
    'Render an inline form in the chat to collect structured input from the user. Use for any deterministic value (IDs, file paths) AND for secrets (kind: "secret"). ' +
    'Secret-kind fields will be encrypted at rest; you will only ever receive a variable name back, never the raw value. ' +
    'NEVER ask for secret values in plain chat text. NEVER echo a secret value in your replies. ' +
    'CANONICAL USE CASE: after add_node on a connector component (ADP, Slack, HubSpot, Stripe, …), if its SECRET-typed inputs (apiKey, botToken, clientCertificate, etc.) are unset, immediately call this tool ONCE with ALL of those inputs as kind: "secret" fields in a single form. Never end the turn by telling the user "you will need to configure the following secrets on the node" — collect them here. ' +
    "After the user submits, you will resume with the form values as this tool's result. Then call set_field_value with the appropriate variable names. " +
    "Use kind: 'connectorInstance' with `vendor: '<slug>'` (e.g. 's3', 'sftp', 'slack') when a node needs a connector binding — the form shows the user a picker over existing org-scoped connections of that vendor PLUS a built-in 'Create new connection' choice, and returns either the chosen connectorInstanceId (UUID) for set_field_value or the literal '__assist_create_new_connection__' when the user wants a fresh connection (then run the credential→connection flow). Prefer this over list_connector_instances + guessing.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: (args, ctx) => {
    const callId = uuidv7();
    ctx.emit({
      type: 'form-prompt',
      messageId: ctx.messageId,
      callId,
      form: {
        title: args.title,
        description: args.description,
        submitLabel: args.submitLabel,
        vendor: args.vendor,
        fields: args.fields,
      },
    });
    return Promise.resolve({ __deferred: true, callId, reason: 'awaiting-form-submission' });
  },
};
