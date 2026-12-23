import { NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RerunVersionModeENUM } from '@kineticflux/shared-dto';
import { describeRunInputs } from '../mutation/config-secrets.js';
import { resolveFlowLabel } from '../org/flow-label.js';
import type { AssistToolDefinition } from '../types.js';
import { refusedIfReplaced } from './refused-if-replaced.js';

const inputSchema = z.object({
  flowRunId: z.string().uuid(),
  // args (flowRunId/inputs) must stay non-secret-shaped — confirmation-resume reconstructs them from the redacted persisted tool-call.
  inputs: z.record(z.string(), z.unknown()).optional(),
  versionMode: z.enum(RerunVersionModeENUM).optional(),
});

export const rerunRunTool: AssistToolDefinition<z.infer<typeof inputSchema>, { flowRunId: string; status: string }> = {
  name: AssistToolNameENUM.RERUN_RUN,
  description:
    'Re-run a previous flow run, as a production run. versionMode "CURRENT" (the default) uses the version of the flow that is published now, which can differ from the one that ran; "ORIGINAL" uses the version that ran. Optionally supply override inputs; omit to replay the original inputs. Requires confirmation before execution.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EXECUTE,
  consequence: 'confirm',
  confirmsVersionOf: async (a, ctx) => {
    if (a.versionMode === RerunVersionModeENUM.ORIGINAL) return undefined;
    // The handler refuses a run that does not exist.
    const run = await ctx.services.runsQuery.get(ctx.organizationId, a.flowRunId).catch((e: unknown) => {
      if (e instanceof NotFoundException) return null;
      throw e;
    });
    return run ? { flowId: run.flowId, which: 'published' } : undefined;
  },
  resolveConfirmationSummary: async (a, ctx) => {
    // Without the run the card names what is known; the handler then refuses a run that does not exist.
    const run = await ctx.services.runsQuery.get(ctx.organizationId, a.flowRunId).catch(() => null);
    const flow = run ? await resolveFlowLabel(ctx, run.flowId) : 'the flow';
    const version = a.versionMode === RerunVersionModeENUM.ORIGINAL ? 'the version of that run' : 'the version that is published now, which can differ from that of the run';
    const ran = run?.flowVersionNumber ? `, which ran version ${run.flowVersionNumber}` : '';
    return { title: 'Re-run in production', detail: `Run ${flow} again in production, after run ${a.flowRunId}${ran}. It uses ${version}.${describeRunInputs(a.inputs)}` };
  },
  handler: async (args, ctx) => {
    const r = await refusedIfReplaced(
      ctx.services.runsRerun.rerun(ctx.organizationId, args.flowRunId, { inputs: args.inputs, versionMode: args.versionMode }, ctx.actorUserId, {
        autoRetry: false, // the assistant and the person in the chat wait for the result
        expectedVersionId: ctx.confirmedVersionId,
      }),
    );
    return { flowRunId: r.flowRunId, status: r.status };
  },
};
