import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z
  .object({
    query: z.string().min(1).max(200),
    category: z.string().optional(),
  })
  .strict();
const Output = z.object({
  results: z.array(
    z.object({
      componentId: z.string(),
      displayName: z.string(),
      category: z.string().optional(),
      aiSummary: z.string().optional(),
    }),
  ),
});

interface ComponentAiMetadataLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

export const searchComponentsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.SEARCH_COMPONENTS,
  description: 'Search the component catalog by case-insensitive substring against displayName and componentId. Optionally filter by category. Returns up to 25 results with their AI summary when available.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow', 'org'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; displayName: string; category?: string; aiSummary?: string }> }).listManifests();
    const metadata = ctx.services.componentAiMetadata as ComponentAiMetadataLike;
    const q = args.query.toLowerCase();
    const matched = manifests
      .filter((m) => !args.category || m.category === args.category)
      .filter((m) => m.displayName.toLowerCase().includes(q) || m.componentId.toLowerCase().includes(q))
      .slice(0, 25);
    // ASSIST-NOTES-1 fix #2: surface the DB-merged aiSummary so the
    // component_ai_metadata override reaches this catalog-browse surface (it used
    // to read the raw manifest and bypass the DB layer). Degrade to the manifest
    // string on any metadata-read failure — search stays useful.
    const results = await Promise.all(
      matched.map(async (m) => {
        let mergedSummary: string | null;
        try {
          mergedSummary = (await metadata.resolveForComponent(m.componentId)).aiSummary;
        } catch {
          mergedSummary = null;
        }
        return { componentId: m.componentId, displayName: m.displayName, category: m.category, aiSummary: mergedSummary ?? m.aiSummary };
      }),
    );
    return { results };
  },
};
