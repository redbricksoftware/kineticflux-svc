import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';
import { capResult } from './cap-result.js';

const inputSchema = z.object({ flowRunId: z.string().uuid() });

export const getRunErrorTool: AssistToolDefinition<z.infer<typeof inputSchema>, unknown> = {
  name: AssistToolNameENUM.GET_RUN_ERROR,
  description: 'Read the error detail of a failed run of the current flow.',
  inputSchema,
  surface: 'flow',
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => capResult(await ctx.services.runInspector.getError(ctx.organizationId, args.flowRunId)),
};
