import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z
  .object({
    componentId: z.string().min(1),
    inputName: z.string().min(1),
  })
  .strict();
const Output = z.object({
  compatibleOutputs: z.array(
    z.object({
      componentId: z.string(),
      outputName: z.string(),
      type: z.string(),
    }),
  ),
});

export const listCompatibleOutputsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.LIST_COMPATIBLE_OUTPUTS,
  description: 'Given a target component and one of its inputs, list all components in the catalog whose outputs would be type-compatible. Use to suggest sensible add_edge sources.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  // Synchronous body wrapped so throws surface as rejected Promises (handler
  // contract) without a no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; inputs: Array<{ name: string; type: string }>; outputs: Array<{ name: string; type: string }> }> }).listManifests();
      const target = manifests.find((m) => m.componentId === args.componentId);
      if (!target) throw new Error(`unknown componentId: ${args.componentId}`);
      const targetInput = target.inputs.find((i) => i.name === args.inputName);
      if (!targetInput) throw new Error(`unknown inputName: ${args.inputName}`);
      const compatible: Array<{ componentId: string; outputName: string; type: string }> = [];
      for (const m of manifests) {
        for (const o of m.outputs ?? []) {
          if (o.type === targetInput.type || targetInput.type === 'any') {
            compatible.push({ componentId: m.componentId, outputName: o.name, type: o.type });
          }
        }
      }
      return { compatibleOutputs: compatible };
    }),
};
