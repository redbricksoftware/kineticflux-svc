import { z } from 'zod';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types';

const Input = z.object({ templateId: z.string().min(1) }).strict();
const Output = z.object({
  appliedVertexCount: z.number(),
  appliedEdgeCount: z.number(),
});

export const applyTemplateTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.APPLY_TEMPLATE,
  description: 'Instantiate a template into the current flow. Only valid when the working flow is empty (no vertices). Vertex/edge ids are regenerated.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    if ((ctx.workingFlowData.vertices as unknown[]).length > 0) {
      throw new Error('apply_template requires an empty flow — found existing vertices. Ask the user to reset or remove nodes first.');
    }
    const out = await (ctx.services.templates as { applyTo: (orgId: string, templateId: string) => Promise<{ vertices: unknown[]; edges: unknown[] }> })
      .applyTo(ctx.organizationId, args.templateId);
    (ctx.workingFlowData.vertices as unknown[]).push(...out.vertices);
    (ctx.workingFlowData.edges as unknown[]).push(...out.edges);
    return { appliedVertexCount: out.vertices.length, appliedEdgeCount: out.edges.length };
  },
};
