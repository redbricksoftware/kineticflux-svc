import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';
import { applySetField } from './apply-set-field.js';

const VarRef = z.object({ variableName: z.string().min(1) }).strict();
const Input = z
  .object({
    vertexId: vertexIdString(),
    fieldName: z.string().min(1),
    value: z.union([z.string(), z.number(), z.boolean(), z.null(), VarRef, z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  })
  .strict();
const Output = z.object({ applied: z.boolean() });

export const setFieldValueTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.SET_FIELD_VALUE,
  description:
    "Set one input field on a vertex in the working flow. Use the snake_case `name` key from get_component_schema (NOT the displayName) as `fieldName` — call get_component_schema first if you are unsure. The value MUST match the input's declared type from the component manifest (string for STRING, integer for INTEGER, boolean for BOOLEAN, etc.). For SECRET fields, the value MUST be a { variableName } reference returned by request_user_input. For CONNECTOR_INSTANCE-typed inputs, the value must be a UUID returned by list_connector_instances or create_connector_instance or request_user_input. NEVER pass a raw secret string here — it will be rejected.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Synchronous validation/mutation wrapped so its many throws surface as
  // rejected Promises (handler contract) without a no-op async (require-await).
  handler: (args, ctx) => Promise.resolve().then(() => applySetField(ctx.workingFlowData!, ctx.services.components, args)),
};
