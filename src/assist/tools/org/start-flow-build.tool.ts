import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

interface FlowsCreateLike {
  create: (
    organizationId: string,
    dto: { name: string },
    actorUserId: string,
  ) => Promise<{ flowId: string; name: string }>;
}

const inputSchema = z.object({
  name: z.string().min(1).max(120),
  seedPrompt: z.string().min(1).max(2000),
});

export const startFlowBuildTool: AssistToolDefinition<
  z.infer<typeof inputSchema>,
  { flowId: string; name: string; seedPrompt: string }
> = {
  name: AssistToolNameENUM.START_FLOW_BUILD,
  description:
    'Start building a new flow. Creates an empty draft flow with the given name and returns it so the UI can open the flow builder seeded with the build instruction. Use when the user wants to BUILD a new flow ("build me a flow that…"). The actual node-by-node build happens in the flow builder, not here.',
  inputSchema,
  surfaces: ['org'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: async (args, ctx) => {
    const flows = ctx.services.flows as FlowsCreateLike;
    const flow = await flows.create(ctx.organizationId, { name: args.name }, ctx.actorUserId);
    return { flowId: flow.flowId, name: flow.name, seedPrompt: args.seedPrompt };
  },
};
