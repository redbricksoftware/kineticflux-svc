import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z.object({}).strict();
const Output = z.object({ categories: z.array(z.string()) });

export const listCategoriesTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.LIST_CATEGORIES,
  description: 'List all distinct component categories available in the catalog. Use this to navigate the catalog before search_components.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow', 'org'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: (_args, ctx) => {
    const manifests = (ctx.services.components as { listManifests: () => Array<{ category?: string }> }).listManifests();
    const set = new Set<string>();
    for (const m of manifests) if (m.category) set.add(m.category);
    return Promise.resolve({ categories: Array.from(set).sort() });
  },
};
