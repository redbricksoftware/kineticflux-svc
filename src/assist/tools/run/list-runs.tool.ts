import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

const inputSchema = z.object({
  status: z.nativeEnum(RunStatusENUM).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

export const listRunsTool: AssistToolDefinition<z.infer<typeof inputSchema>, Array<{ flowRunId: string; status: string; enqueuedAt: Date | null; finishedAt: Date | null }>> = {
  name: AssistToolNameENUM.LIST_RUNS,
  description: 'List recent runs of the current flow. Optionally filter by status. Returns a compact projection — use get_run_status for detail on a specific run, or get_vertex_output for vertex result data.',
  inputSchema,
  surfaces: ['flow'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const rows = await ctx.services.runsQuery.list(ctx.organizationId, {
      flowId: ctx.flowId,
      status: args.status,
      limit: args.limit,
    });
    return rows.map((r) => ({
      flowRunId: r.flowRunId,
      status: r.status,
      enqueuedAt: r.enqueuedAt,
      finishedAt: r.finishedAt,
    }));
  },
};
