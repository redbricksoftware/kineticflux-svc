import { z } from 'zod';
import { AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { withVersions } from '../../../flows/stepVersions.js';
import { rewriteRefsInStepData } from './rewrite-refs.js';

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
    const rawVertices = out.vertices as FlowNode[];
    const rawEdges = out.edges as FlowEdge[];

    // SVC-BUG-189: regenerate vertex/edge ids (the description already promises this, but
    // applyTo returned nodes/edges VERBATIM). Without this, every flow instantiated from a
    // template SHARES node/edge UUIDs across flows — and, for PLATFORM templates, across orgs —
    // and a template carrying duplicate ids is spliced in unchecked. Build an old→new node-id
    // map, mint fresh ids, rewire every edge endpoint through the map, mint fresh edge ids, and
    // rewrite any `{{oldNodeId…}}` template expressions in node config, and the ids with which the
    // two ends of a loop name each other, to the new ids so intra-template references still resolve.
    const idMap = new Map<string, string>();
    for (const v of rawVertices) idMap.set(v.id, uuidv7());
    const vertices: FlowNode[] = withVersions(rawVertices).map((v) => ({
      ...v,
      id: idMap.get(v.id)!,
      data: rewriteRefsInStepData(v.data ?? {}, idMap),
    }));
    const edges: FlowEdge[] = rawEdges.map((e) => ({
      ...e,
      id: uuidv7(),
      source: idMap.get(e.source) ?? e.source,
      target: idMap.get(e.target) ?? e.target,
    }));

    workingFlowData.nodes.push(...vertices);
    workingFlowData.edges.push(...edges);
    return { appliedVertexCount: vertices.length, appliedEdgeCount: edges.length };
  },
};
