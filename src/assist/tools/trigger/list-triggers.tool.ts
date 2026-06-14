import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, TriggerKindENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';
import { TRIGGER_KIND_BY_COMPONENT_ID, isTriggerComponentId } from './trigger-catalog.js';

const inputSchema = z.object({}).strict();
type TriggerSummary = { componentId: string; displayName: string; kind: TriggerKindENUM; description: string; configurableFields: string[] };
const outputSchema = z.object({
  triggers: z.array(z.object({ componentId: z.string(), displayName: z.string(), kind: z.nativeEnum(TriggerKindENUM), description: z.string(), configurableFields: z.array(z.string()) })),
});

interface ManifestLike {
  componentId: string;
  displayName?: string;
  aiSummary?: string;
  inputs?: Array<{ name: string; readOnly?: boolean }>;
}

export const listTriggersTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.LIST_TRIGGERS,
  description: "List the trigger types that can start this flow (webhook, manual, connector, and schedule triggers). Returns each trigger's componentId, kind, and the fields you can configure with set_field_value. Use add_trigger to add one.",
  inputSchema,
  outputSchema,
  surfaces: ['flow'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: (_args, ctx) =>
    Promise.resolve().then(() => {
      const manifests = (ctx.services.components as { listManifests: () => ManifestLike[] }).listManifests();
      const triggers: TriggerSummary[] = [];
      for (const m of manifests) {
        if (!isTriggerComponentId(m.componentId)) continue;
        const configurableFields = (m.inputs ?? []).filter((i) => i.readOnly !== true).map((i) => i.name);
        triggers.push({
          componentId: m.componentId,
          displayName: m.displayName ?? m.componentId,
          kind: TRIGGER_KIND_BY_COMPONENT_ID[m.componentId],
          description: m.aiSummary ?? m.displayName ?? m.componentId,
          configurableFields,
        });
      }
      return { triggers };
    }),
};
