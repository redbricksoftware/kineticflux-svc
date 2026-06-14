import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z.object({ templateId: z.string().min(1) }).strict();
const Output = z.object({
  templateId: z.string(),
  name: z.string(),
  aiSummary: z.string().nullable(),
  aiUsageNotes: z.string().nullable(),
});

export const getTemplateInstructionsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.GET_TEMPLATE_INSTRUCTIONS,
  description: "Pull a template's name + AI usage notes for one templateId. Use after list_templates / available templates surface to plan an apply_template call.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const tpls = await (ctx.services.templates as { listForOrg: (orgId: string) => Promise<Array<{ id: string; name: string; aiSummary?: string | null; aiUsageNotes?: string | null }>> }).listForOrg(ctx.organizationId);
    const tpl = tpls.find((t) => t.id === args.templateId);
    if (!tpl) throw new Error(`template not visible to this org: ${args.templateId}`);
    return {
      templateId: tpl.id,
      name: tpl.name,
      aiSummary: tpl.aiSummary ?? null,
      aiUsageNotes: tpl.aiUsageNotes ?? null,
    };
  },
};
