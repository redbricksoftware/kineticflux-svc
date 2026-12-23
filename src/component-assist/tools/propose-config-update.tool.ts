import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../../assist/tools/types.js';

const Input = z
  .object({
    patch: z.record(z.string(), z.unknown()),
    rationale: z.string().min(1).max(2000),
  })
  .strict();

const Output = z.object({
  patch: z.record(z.string(), z.unknown()),
  rationale: z.string(),
});

export const proposeConfigUpdateTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.PROPOSE_CONFIG_UPDATE,
  description:
    "Propose a partial update to the settings of the target vertex. Return ONE JSON patch (object of fieldName -> new value) plus a short rationale. Do NOT include secret values — use { variableName } references when proposing secret-bearing fields. Only patch fields that exist on this component's manifest.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['popover'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: (args) => Promise.resolve({ patch: args.patch, rationale: args.rationale }),
};
