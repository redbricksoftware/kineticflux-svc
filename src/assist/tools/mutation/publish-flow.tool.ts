import type { EntityManager } from 'typeorm';
import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { PublishWarning } from '../../../flows/services/flow.service.js';
import type { AssistToolDefinition, AssistToolWorkingFlowData } from '../types.js';

// Local structural view of the flows facade this tool needs. ctx.services.flows is
// typed `unknown` in AssistToolServices; the real instance (FlowService, wired via
// the 'FlowsService' provider) has both methods.
interface FlowsPublishLike {
  updateData: (orgId: string, flowId: string, data: AssistToolWorkingFlowData, actorUserId?: string, guard?: (em: EntityManager) => Promise<void>) => Promise<void>;
  publish: (orgId: string, flowId: string, actorUserId: string) => Promise<{ publishedVersionId: string; publishedVersionNumber: number; publishedAt: Date; warnings?: PublishWarning[] }>;
}

const inputSchema = z.object({}).strict();
const outputSchema = z.object({
  publishedVersionId: z.string(),
  versionNumber: z.number().int(),
  publishedAt: z.string(),
  warnings: z.array(z.discriminatedUnion('code', [z.object({ code: z.literal('STEP_NEVER_RUNS'), nodeId: z.string(), inputNames: z.array(z.string()) }), z.object({ code: z.literal('TRIGGER_SWITCHED_OFF'), nodeId: z.string() })])).optional(),
});

export const publishFlowTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.PUBLISH_FLOW,
  description:
    'Publish the current flow: make the draft the runnable (published) version that live runs and triggers use. Requires user confirmation. The flow must be complete (all required fields set, secrets bound) — publishing surfaces any completeness errors so you can fix them first. `warnings` in the result name steps that can never run and triggers that are switched off; tell the user about them. Do NOT publish as part of a test/fix loop.',
  inputSchema,
  outputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_PUBLISH,
  consequence: 'confirm',
  confirmationSummary: () => ({ title: 'Publish flow', detail: 'Make the current draft the runnable (published) version. Live runs and triggers will use it.' }),
  handler: async (_args, ctx) => {
    const flows = ctx.services.flows as FlowsPublishLike;
    // Flush in-memory edits to the draft first so publish promotes the latest graph
    // even when set_field_value/add_trigger ran earlier in this same turn (assist
    // otherwise persists only at end-of-turn).
    await flows.updateData(ctx.organizationId, ctx.flowId!, ctx.workingFlowData!, ctx.actorUserId, ctx.guardSave);
    const r = await flows.publish(ctx.organizationId, ctx.flowId!, ctx.actorUserId);
    return { publishedVersionId: r.publishedVersionId, versionNumber: r.publishedVersionNumber, publishedAt: r.publishedAt.toISOString(), ...(r.warnings?.length ? { warnings: r.warnings } : {}) };
  },
};
