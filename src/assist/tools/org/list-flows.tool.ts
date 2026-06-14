import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

interface FlowsListLike {
  listForOrg: (
    orgId: string,
    limit?: number,
    cursor?: string,
  ) => Promise<{
    items: Array<{ flowId: string; name: string; isActive?: boolean }>;
    nextCursor: string | null;
  }>;
}

const inputSchema = z.object({
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});

export const listFlowsTool: AssistToolDefinition<z.infer<typeof inputSchema>, unknown> = {
  name: AssistToolNameENUM.LIST_FLOWS,
  description:
    'List flows in the organization (paginated). Use this to resolve a flow NAME the user mentions to its flowId before any operate action, and to answer "what flows do I have". Returns flowId, name, and isActive.',
  inputSchema,
  surfaces: ['org'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const flows = ctx.services.flows as FlowsListLike;
    const { items, nextCursor } = await flows.listForOrg(ctx.organizationId, args.limit, args.cursor);
    return {
      flows: items.map((f) => ({ flowId: f.flowId, name: f.name, isActive: f.isActive })),
      nextCursor,
    };
  },
};
