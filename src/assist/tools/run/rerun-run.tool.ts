import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

const inputSchema = z.object({
  flowRunId: z.string().uuid(),
  // args (flowRunId/inputs) must stay non-secret-shaped — confirmation-resume reconstructs them from the redacted persisted tool-call.
  inputs: z.record(z.string(), z.unknown()).optional(),
});

export const rerunRunTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string }> = {
  name: AssistToolNameENUM.RERUN_RUN,
  description: 'Re-run a previous flow run. Optionally supply override inputs; omit to replay the original inputs. Requires confirmation before execution.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequence: 'confirm',
  confirmationSummary: (a) => ({ title: 'Re-run', detail: `Re-run flow run ${a.flowRunId}.` }),
  handler: async (args, ctx) => {
    const r = await ctx.services.runsRerun.rerun(ctx.organizationId, args.flowRunId, { inputs: args.inputs }, ctx.actorUserId, {
      autoRetry: false, // the assistant and the person in the chat wait for the result
    });
    return { flowRunId: r.flowRunId, status: r.status };
  },
};
