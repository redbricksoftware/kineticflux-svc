import { z } from 'zod';
import { AssistToolNameENUM, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import type { AssistToolDefinition } from '../types.js';
import { TRIGGER_COMPONENT_IDS, TRIGGER_KIND_BY_COMPONENT_ID, WEBHOOK_TRIGGER_COMPONENT_ID, isTriggerComponentId } from './trigger-catalog.js';

const inputSchema = z
  .object({
    componentId: z.string().min(1),
    position: z.object({ x: z.number(), y: z.number() }).optional(),
    requireSignature: z.boolean().optional(),
  })
  .strict();
const outputSchema = z.object({ vertexId: z.string(), credentialsHint: z.string() });

const WEBHOOK_HINT = "The webhook URL and signing key are generated when the flow is saved/published. Open the flow's Trigger settings panel to copy them — they are shown once. Never ask the user to paste a secret into the chat.";
const NO_CRED_HINT = 'This trigger needs no credentials.';

export const addTriggerTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.ADD_TRIGGER,
  description:
    'Add a trigger that starts this flow. Pass a trigger componentId from list_triggers (e.g. generic.webhook_trigger). For webhooks, set requireSignature to require a signed body. The webhook URL + signing key appear in the flow\'s Trigger settings panel after save — never put a secret in the chat. Returns the new vertexId.',
  inputSchema,
  outputSchema,
  surface: 'flow',
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      if (!isTriggerComponentId(args.componentId)) {
        throw new Error(`"${args.componentId}" is not a trigger we can add yet. Supported triggers: [${TRIGGER_COMPONENT_IDS.join(', ')}]. (Schedule/queue/polling triggers are not supported yet.)`);
      }
      const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string }> }).listManifests();
      if (!manifests.find((m) => m.componentId === args.componentId)) {
        throw new Error(`trigger component "${args.componentId}" is not registered in this deployment.`);
      }
      const id = uuidv7();
      const data: Record<string, unknown> = { componentId: args.componentId };
      if (args.componentId === WEBHOOK_TRIGGER_COMPONENT_ID) {
        data.requireSignature = args.requireSignature ?? false;
      }
      const node: FlowNode = {
        id,
        type: COMPONENT_NODE_TYPE,
        position: args.position ?? { x: 80, y: 80 },
        data,
      };
      ctx.workingFlowData.nodes.push(node);
      const credentialsHint = TRIGGER_KIND_BY_COMPONENT_ID[args.componentId] === 'WEBHOOK' ? WEBHOOK_HINT : NO_CRED_HINT;
      return { vertexId: id, credentialsHint };
    }),
};
