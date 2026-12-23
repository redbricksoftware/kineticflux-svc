import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

const inputSchema = z.object({ flowRunId: z.string().uuid() });

export const cancelRunTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string }> = {
  name: AssistToolNameENUM.CANCEL_RUN,
  description: 'Cancel a queued or running flow run. Requires confirmation before execution. For QUEUED runs the cancellation is immediate; for RUNNING runs the worker is signalled to abort.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequence: 'confirm',
  confirmationSummary: (a) => ({ title: 'Cancel run', detail: `Cancel flow run ${a.flowRunId}.` }),
  handler: async (args, ctx) => ctx.services.runsCancel.cancel(ctx.organizationId, args.flowRunId, ctx.actorUserId),
};
