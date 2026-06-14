import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

const inputSchema = z.object({ flowRunId: z.string().uuid() });

export const getRunStatusTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string; startedAt: Date | null; finishedAt: Date | null; hasError: boolean }> = {
  name: AssistToolNameENUM.GET_RUN_STATUS,
  description: 'Get the current status of a flow run. Returns status, timing fields, and whether the run has an error. Does NOT return the full result payload — use get_vertex_output for that.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    // svc-07-F1: pass flowId so the lookup is constrained to the declared flow.
    const r = await ctx.services.runsQuery.get(ctx.organizationId, args.flowRunId, { flowId: ctx.flowId });
    return {
      flowRunId: r.flowRunId,
      status: r.status,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      hasError: !!r.error,
    };
  },
};
