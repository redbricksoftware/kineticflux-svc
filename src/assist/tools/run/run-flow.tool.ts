import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { describeRunInputs, runInputsProblem } from '../mutation/config-secrets.js';
import type { AssistToolDefinition } from '../types.js';
import { refusedIfReplaced } from './refused-if-replaced.js';
import { withSavedFlow } from '../with-saved-flow.js';

const inputSchema = z
  .object({
    mode: z.enum(['test', 'prod']).default('test'),
    inputs: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((a, refinement) => {
    const message = runInputsProblem(a.mode, a.inputs);
    if (message) refinement.addIssue({ code: 'custom', path: ['inputs'], message });
  });

export const runFlowTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string }> = {
  name: AssistToolNameENUM.RUN_FLOW,
  description: 'Run (execute) the current flow. Use mode "test" for a sandboxed test run; "prod" runs against production and requires confirmation.',
  inputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequenceFor: (a) => (a.mode === 'prod' ? 'confirm' : undefined),
  confirmsVersionOf: (a, ctx) => (a.mode === 'prod' ? { flowId: ctx.flowId!, which: 'published' } : undefined),
  confirmationSummary: (a) => ({ title: 'Run flow', detail: `Run this flow against ${a.mode === 'prod' ? 'production' : 'test'}.${describeRunInputs(a.inputs)}` }),
  handler: async (args, ctx) => {
    const start = (expectedVersionId?: string | null) =>
      ctx.services.runsEnqueue.enqueue({
        organizationId: ctx.organizationId,
        flowId: ctx.flowId!,
        actorUserId: ctx.actorUserId,
        triggeredBy: RunTriggerENUM.ASSIST,
        inputs: args.inputs,
        mode: args.mode,
        draftJustSaved: args.mode === 'test',
        expectedVersionId,
        autoRetry: false, // the assistant and the person in the chat wait for the result
      });
    // A test runs the saved draft, and edits of this turn are saved only at its end.
    const run = args.mode === 'test' ? await withSavedFlow(ctx, { always: false }, start) : await refusedIfReplaced(start(ctx.confirmedVersionId));
    return { flowRunId: run.flowRunId, status: run.status };
  },
};
