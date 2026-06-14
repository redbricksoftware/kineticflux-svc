import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z.object({}).strict();
const Output = z.object({
  variables: z.array(
    z.object({
      variableName: z.string(),
      displayName: z.string().nullable(),
      kind: z.string().nullable(),
    }),
  ),
});

type ListVariableNamesForFlow = (organizationId: string, flowId: string) => Promise<Array<{ variableName: string; displayName: string | null; kind: string | null }>>;

export const listUserVariablesTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.LIST_USER_VARIABLES,
  description:
    'List the names of secret variables already created for THIS flow in THIS organization. Returns names only — never values. ' +
    "Use this to avoid prompting the user for credentials they've already provided. To create a new variable, use request_user_input with kind: secret.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (_args, ctx) => {
    const svc = ctx.services.secretRefs as { listVariableNamesForFlow: ListVariableNamesForFlow };
    const rows = await svc.listVariableNamesForFlow(ctx.organizationId, ctx.flowId!);
    return { variables: rows };
  },
};
