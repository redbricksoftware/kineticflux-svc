import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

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
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: async (args, ctx) => {
    const workingFlowData = ctx.workingFlowData!;
    if (workingFlowData.nodes.length > 0) {
      throw new Error('apply_template requires an empty flow — found existing vertices. Ask the user to reset or remove nodes first.');
    }
    // templates.applyTo still wraps the React Flow nodes under a `vertices`
    // field. The items themselves are already FlowNode-shaped (Template.nodes
    // is FlowNode[]). Rename at this boundary.
    const out = await (ctx.services.templates as { applyTo: (orgId: string, templateId: string) => Promise<{ vertices: unknown[]; edges: unknown[] }> }).applyTo(ctx.organizationId, args.templateId);
    workingFlowData.nodes.push(...(out.vertices as FlowNode[]));
    workingFlowData.edges.push(...(out.edges as FlowEdge[]));
    return { appliedVertexCount: out.vertices.length, appliedEdgeCount: out.edges.length };
  },
};
