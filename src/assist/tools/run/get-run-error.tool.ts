import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';
import { capResult } from './cap-result.js';
import { hideSecretsInValue } from '../mutation/config-secrets.js';

const inputSchema = z.object({ flowRunId: z.string().uuid() });

export const getRunErrorTool: AssistToolDefinition<z.infer<typeof inputSchema>, unknown> = {
  name: AssistToolNameENUM.GET_RUN_ERROR,
  description: 'Read the error detail of a failed run of the current flow.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  // svc-07-F1: pass flowId so the lookup is constrained to the declared flow —
  // the MCP dispatcher's flow→org ownership check is otherwise decorative here.
  handler: async (args, ctx) => capResult(hideSecretsInValue(await ctx.services.runInspector.getError(ctx.organizationId, args.flowRunId, { flowId: ctx.flowId }), undefined, true)),
};
