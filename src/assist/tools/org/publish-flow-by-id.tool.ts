import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { PublishWarning } from '../../../flows/services/flow.service.js';
import { flowChangedSinceQuestion, isStaleVersion } from '../../services/flow-changed-meanwhile.js';
import type { AssistToolDefinition } from '../types.js';
import { resolveFlowLabel } from './flow-label.js';

interface FlowsPublishLike {
  /** Org-guard: throws NotFoundException when the flow does not exist in this org. */
  findOne: (organizationId: string, flowId: string) => Promise<{ flowId: string; name: string }>;
  publish: (organizationId: string, flowId: string, actorUserId: string, expectedVersionId?: string) => Promise<{ publishedVersionId: string; publishedVersionNumber: number; publishedAt: Date; warnings?: PublishWarning[] }>;
}

const inputSchema = z.object({ flowId: z.string().uuid() });
const outputSchema = z.object({
  publishedVersionId: z.string(),
  versionNumber: z.number().int(),
  publishedAt: z.string(),
  warnings: z.array(z.discriminatedUnion('code', [z.object({ code: z.literal('STEP_NEVER_RUNS'), nodeId: z.string(), inputNames: z.array(z.string()) }), z.object({ code: z.literal('TRIGGER_SWITCHED_OFF'), nodeId: z.string() })])).optional(),
});

export const publishFlowByIdTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.PUBLISH_FLOW_BY_ID,
  description:
    "Publish a flow identified by flowId: make its draft the runnable (published) version that live runs and triggers use. Requires confirmation. The flow must be complete — publishing surfaces completeness errors. `warnings` in the result name steps that can never run and triggers that are switched off; tell the user about them. Unlike the in-canvas publish, this promotes the flow's EXISTING draft (there is no in-memory edit to flush). The flowId must come from list_flows.",
  inputSchema,
  outputSchema,
  surfaces: ['org'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_PUBLISH,
  consequence: 'confirm',
  confirmsVersionOf: (args) => ({ flowId: args.flowId, which: 'draft' }),
  // SVC-SEC-172: resolve the flow's real NAME (org-scoped) before the confirmation gate so
  // the card names a human-recognizable flow, not just an opaque model-supplied UUID.
  resolveConfirmationSummary: async (a, ctx) => ({
    title: 'Publish flow',
    detail: `Make the draft of ${await resolveFlowLabel(ctx, a.flowId)} the runnable (published) version. Live runs and triggers will use it.`,
  }),
  handler: async (args, ctx) => {
    const flows = ctx.services.flows as FlowsPublishLike;
    // Org-guard: findOne throws NotFoundException if the flow does not exist in this org.
    await flows.findOne(ctx.organizationId, args.flowId);
    const r = await flows.publish(ctx.organizationId, args.flowId, ctx.actorUserId, ctx.confirmedVersionId).catch((e: unknown) => {
      throw isStaleVersion(e) ? flowChangedSinceQuestion({ which: 'draft' }) : e;
    });
    return {
      publishedVersionId: r.publishedVersionId,
      versionNumber: r.publishedVersionNumber,
      publishedAt: r.publishedAt.toISOString(),
      ...(r.warnings?.length ? { warnings: r.warnings } : {}),
    };
  },
};
