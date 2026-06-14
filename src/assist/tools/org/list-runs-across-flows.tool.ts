import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

const inputSchema = z.object({
  flowId: z.string().uuid().optional(),
  status: z.nativeEnum(RunStatusENUM).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

export const listRunsAcrossFlowsTool: AssistToolDefinition<
  z.infer<typeof inputSchema>,
  Array<{ flowRunId: string; flowId: string; status: string; enqueuedAt: Date | null; finishedAt: Date | null }>
> = {
  name: AssistToolNameENUM.LIST_RUNS_ACROSS_FLOWS,
  description:
    'List recent runs across ALL flows in the organization (e.g. "which flows failed last night?"). Optionally filter by flowId or status. Returns flowId per row — call list_flows to map flowId to a human name. Use get_run_status / get_run_error / get_vertex_output for detail on a specific run.',
  inputSchema,
  surfaces: ['org'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const rows = await ctx.services.runsQuery.list(ctx.organizationId, {
      flowId: args.flowId,
      status: args.status,
      limit: args.limit,
    });
    return rows.map((r) => ({
      flowRunId: r.flowRunId,
      flowId: r.flowId,
      status: r.status,
      enqueuedAt: r.enqueuedAt,
      finishedAt: r.finishedAt,
    }));
  },
};
