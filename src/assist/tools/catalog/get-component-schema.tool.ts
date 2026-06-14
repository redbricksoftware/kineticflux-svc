import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z.object({ componentId: z.string().min(1) }).strict();
const Output = z.object({
  componentId: z.string(),
  displayName: z.string(),
  category: z.string().optional(),
  inputs: z.array(z.unknown()),
  outputs: z.array(z.unknown()),
  aiSummary: z.string().nullable().optional(),
  aiSystemPromptNotes: z.string().nullable().optional(),
});

export const getComponentSchemaTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.GET_COMPONENT_SCHEMA,
  description: 'Return the full input/output schema for one component plus its AI summary and system-prompt notes. Use before add_node or set_field_value.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow', 'org'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; displayName: string; category?: string; inputs: unknown[]; outputs: unknown[]; aiSummary?: string }> }).listManifests();
    const m = manifests.find((x) => x.componentId === args.componentId);
    if (!m) throw new Error(`unknown componentId: ${args.componentId}`);
    const aiMeta = await (ctx.services.componentAiMetadata as { resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }> }).resolveForComponent(args.componentId);
    return {
      componentId: m.componentId,
      displayName: m.displayName,
      category: m.category,
      inputs: m.inputs,
      outputs: m.outputs,
      aiSummary: aiMeta.aiSummary ?? m.aiSummary ?? null,
      aiSystemPromptNotes: aiMeta.aiSystemPromptNotes ?? null,
    };
  },
};
