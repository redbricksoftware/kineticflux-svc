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

interface ComponentAiMetadataLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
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
  handler: async (_args, ctx) => {
    const manifests = (ctx.services.components as { listManifests: () => ManifestLike[] }).listManifests();
    const metadata = ctx.services.componentAiMetadata as ComponentAiMetadataLike;
    const triggerManifests = manifests.filter((m) => isTriggerComponentId(m.componentId));
    const triggers: TriggerSummary[] = await Promise.all(
      triggerManifests.map(async (m) => {
        const configurableFields = (m.inputs ?? []).filter((i) => i.readOnly !== true).map((i) => i.name);
        // ASSIST-NOTES-1 fix #2: the description is the DB-merged aiSummary so the
        // component_ai_metadata override reaches this catalog-browse surface (it
        // used to read the raw manifest and bypass the DB layer). Degrade to the
        // manifest string on any metadata-read failure — the list stays useful.
        let mergedSummary: string | null;
        try {
          mergedSummary = (await metadata.resolveForComponent(m.componentId)).aiSummary;
        } catch {
          mergedSummary = null;
        }
        return {
          componentId: m.componentId,
          displayName: m.displayName ?? m.componentId,
          kind: TRIGGER_KIND_BY_COMPONENT_ID[m.componentId],
          description: mergedSummary ?? m.aiSummary ?? m.displayName ?? m.componentId,
          configurableFields,
        };
      }),
    );
    return { triggers };
  },
};
