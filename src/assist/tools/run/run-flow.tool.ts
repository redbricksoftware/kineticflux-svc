import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

const inputSchema = z.object({
  mode: z.enum(['test', 'prod']).default('test'),
  inputs: z.record(z.string(), z.unknown()).optional(),
});

// NOTE: run_flow args (mode, inputs) must remain non-secret-shaped — the confirmation-resume
// path reconstructs them from the redacted persisted tool-call block. Secrets travel as field
// {variableName} refs, never as run inputs.
export const runFlowTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string }> = {
  name: AssistToolNameENUM.RUN_FLOW,
  description: 'Run (execute) the current flow. Use mode "test" for a sandboxed test run; "prod" runs against production and requires confirmation.',
  inputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequenceFor: (a) => (a.mode === 'prod' ? 'confirm' : undefined),
  confirmationSummary: (a) => ({ title: 'Run flow', detail: `Run this flow against ${a.mode === 'prod' ? 'production' : 'test'}.` }),
  handler: async (args, ctx) => {
    // A test runs the saved draft, and edits of this turn are saved only at its end.
    if (args.mode === 'test') await ctx.saveWorkingFlow?.();
    const run = await ctx.services.runsEnqueue.enqueue({
      organizationId: ctx.organizationId,
      flowId: ctx.flowId!,
      actorUserId: ctx.actorUserId,
      triggeredBy: RunTriggerENUM.ASSIST,
      inputs: args.inputs,
      mode: args.mode,
      draftJustSaved: args.mode === 'test',
      autoRetry: false, // the assistant and the person in the chat wait for the result
    });
    return { flowRunId: run.flowRunId, status: run.status };
  },
};
