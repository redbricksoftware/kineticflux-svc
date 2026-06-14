import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';
import { capResult } from './cap-result.js';

const inputSchema = z.object({
  flowRunId: z.string().uuid(),
  vertexId: z.string().min(1),
});

export const getVertexOutputTool: AssistToolDefinition<z.infer<typeof inputSchema>, unknown> = {
  name: AssistToolNameENUM.GET_VERTEX_OUTPUT,
  description: 'Read the output of a specific vertex (node) from a completed flow run. Large outputs are truncated to 8 KB to protect context budget.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  // svc-07-F1: pass flowId so the lookup is constrained to the declared flow.
  handler: async (args, ctx) => capResult(await ctx.services.runInspector.getVertexOutput(ctx.organizationId, args.flowRunId, args.vertexId, { flowId: ctx.flowId })),
};
