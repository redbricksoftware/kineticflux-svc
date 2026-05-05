import { randomUUID } from 'crypto';
import { z } from 'zod';
import { AssistToolNameENUM, FlowNode } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/dist/components/component-node.dto';
import { AssistToolDefinition } from '../types';

const Input = z
  .object({
    componentId: z.string().min(1),
    position: z.object({ x: z.number(), y: z.number() }),
    initialConfig: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const Output = z.object({ vertexId: z.string() });

export const addNodeTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.ADD_NODE,
  description: 'Add a new vertex to the working flow. Validate componentId via get_component_schema first. Returns the new vertex id.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string }> }).listManifests();
    if (!manifests.find((m) => m.componentId === args.componentId)) {
      throw new Error(`unknown componentId: ${args.componentId}`);
    }
    const id = randomUUID();
    const node: FlowNode = {
      id,
      type: COMPONENT_NODE_TYPE,
      position: args.position,
      data: { componentId: args.componentId, ...(args.initialConfig ?? {}) },
    };
    ctx.workingFlowData.nodes.push(node);
    return { vertexId: id };
  },
};
