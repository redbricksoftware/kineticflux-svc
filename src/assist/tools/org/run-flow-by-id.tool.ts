import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { describeRunInputs, runInputsProblem } from '../mutation/config-secrets.js';
import type { AssistToolDefinition } from '../types.js';
import { refusedIfReplaced } from '../run/refused-if-replaced.js';
import { resolveFlowLabel } from './flow-label.js';
import { connectionsOfTestRun, describeTestRun, draftOfCall, testRunConsequence } from '../run/test-run.js';
import { flowChangedSinceQuestion, flowNotSeen, isStaleVersion } from '../../services/flow-changed-meanwhile.js';

interface FlowsFindOneLike {
  findOne: (organizationId: string, flowId: string) => Promise<{ flowId: string; name: string }>;
}

const inputSchema = z
  .object({
    flowId: z.string().uuid(),
    mode: z.enum(['test', 'prod']).default('test'),
    inputs: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((a, refinement) => {
    const message = runInputsProblem(a.mode, a.inputs);
    if (message) refinement.addIssue({ code: 'custom', path: ['inputs'], message });
  });

export const runFlowByIdTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string }> = {
  name: AssistToolNameENUM.RUN_FLOW_BY_ID,
  description:
    'Run (execute) a flow identified by flowId. Mode "test" runs the draft; "prod" runs the published version (requires confirmation). A test run is real: it runs the draft with the live connections of its steps, so what a step sends, creates or deletes really happens. When a step may do that, the user is asked first: the card names those steps and their connections. The flowId must come from list_flows — do not guess. Args (flowId, mode, inputs) must stay non-secret-shaped.',
  inputSchema,
  surfaces: ['org'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequenceFor: async (a, ctx) => {
    if (a.mode === 'prod') return 'confirm';
    const draft = await draftOfCall(ctx, a.flowId);
    return draft ? testRunConsequence(draft.graph, a.inputs, ctx) : undefined; // nothing to run: the run is refused
  },
  confirmsVersionOf: async (a, ctx) => (a.mode === 'prod' ? { flowId: a.flowId, which: 'published' } : { flowId: a.flowId, which: 'draft', forTest: true, flowVersionId: (await draftOfCall(ctx, a.flowId))?.flowVersionId ?? null }),
  confirmsConnections: async (a, ctx) => {
    const draft = a.mode === 'prod' ? null : await draftOfCall(ctx, a.flowId);
    return draft ? connectionsOfTestRun(draft.graph, ctx) : [];
  },
  // SVC-SEC-172: resolve the flow's real NAME (org-scoped) before the confirmation gate so
  // the card shows a human-recognizable label, not just an opaque model-supplied UUID the
  // user cannot verify. A hallucinated/injected flowId pointing at a DIFFERENT same-org flow
  // would otherwise sail through the gate. findOne is org-scoped (cross-org → 404). Fall back
  // to the bare id only if resolution fails (transient error); a valid id always resolves.
  resolveConfirmationSummary: async (a, ctx) => {
    const flow = await resolveFlowLabel(ctx, a.flowId);
    if (a.mode === 'prod') return { title: 'Run flow', detail: `Run ${flow} against production.${describeRunInputs(a.inputs)}` };
    const draft = await draftOfCall(ctx, a.flowId);
    return { title: 'Test flow', detail: `Run the draft of ${flow} as a test.${draft ? await describeTestRun(draft.graph, ctx) : ''}${describeRunInputs(a.inputs)}` };
  },
  handler: async (args, ctx) => {
    // Org-guard: findOne throws NotFoundException if the flow does not exist in this org.
    await (ctx.services.flows as FlowsFindOneLike).findOne(ctx.organizationId, args.flowId);
    const start = (expectedVersionId?: string) =>
      ctx.services.runsEnqueue.enqueue({
        organizationId: ctx.organizationId,
        flowId: args.flowId,
        actorUserId: ctx.actorUserId,
        triggeredBy: RunTriggerENUM.ASSIST,
        inputs: args.inputs,
        mode: args.mode,
        expectedVersionId,
        autoRetry: false, // the assistant and the person in the chat wait for the result
      });
    // A test without a question is of the draft that was looked at: one with other steps may need the question.
    const run =
      args.mode === 'prod'
        ? await refusedIfReplaced(start(ctx.confirmedVersionId))
        : await start(ctx.confirmedVersionId ?? (await draftOfCall(ctx, args.flowId))?.flowVersionId).catch((e: unknown) => {
            if (!isStaleVersion(e)) throw e;
            throw ctx.confirmedVersionId ? flowChangedSinceQuestion({ which: 'draft', forTest: true }) : flowNotSeen();
          });
    return { flowRunId: run.flowRunId, status: run.status };
  },
};
