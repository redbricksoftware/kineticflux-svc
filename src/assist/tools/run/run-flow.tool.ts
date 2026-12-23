import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { describeRunInputs, runInputsProblem } from '../mutation/config-secrets.js';
import type { AssistToolDefinition } from '../types.js';
import { refusedIfReplaced } from './refused-if-replaced.js';
import { connectionsOfTestRun, describeTestRun, testRunConsequence } from './test-run.js';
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
  description:
    'Run (execute) the current flow. Mode "test" runs the draft; "prod" runs the published version and requires confirmation. A test run is real: it runs the draft with the live connections of its steps, so what a step sends, creates or deletes really happens. When a step may do that, the user is asked first: the card names those steps and their connections.',
  inputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequenceFor: (a, ctx) => (a.mode === 'prod' ? 'confirm' : testRunConsequence(ctx.workingFlowData!, a.inputs, ctx)),
  confirmsVersionOf: (a, ctx) => ({ flowId: ctx.flowId!, ...(a.mode === 'prod' ? { which: 'published' } : { which: 'draft', forTest: true }) }),
  confirmsConnections: (a, ctx) => (a.mode === 'prod' ? [] : connectionsOfTestRun(ctx.workingFlowData!, ctx)),
  resolveConfirmationSummary: async (a, ctx) =>
    a.mode === 'prod'
      ? { title: 'Run flow', detail: `Run this flow against production.${describeRunInputs(a.inputs)}` }
      : { title: 'Test flow', detail: `Run the draft of this flow as a test.${await describeTestRun(ctx.workingFlowData!, ctx)}${describeRunInputs(a.inputs)}` },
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
