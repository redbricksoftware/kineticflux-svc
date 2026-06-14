import { z } from 'zod';
import { AssistToolNameENUM, FlowNode, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { AssistToolDefinition } from '../types.js';
import { deepScanForSecret } from './secret-pattern-detector.js';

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
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Synchronous body wrapped so the unknown-componentId throw surfaces as a
  // rejected Promise (handler contract) without a no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; displayName?: string }> }).listManifests();
      if (!manifests.find((m) => m.componentId === args.componentId)) {
        throw new Error(unknownComponentError(args.componentId, manifests));
      }
      // svc-06-F1: scan initialConfig for secret-shaped values before spreading
      // them onto node.data — matches the defense-in-depth guard applied by
      // create/update_connector_instance (deepScanForSecret) and set_field_value
      // (looksLikeSecret). The model must use request_user_input for secrets.
      if (args.initialConfig !== undefined && deepScanForSecret(args.initialConfig)) {
        throw new Error('initialConfig contains a secret-shaped value. Use request_user_input to obtain secrets from the user instead of placing them directly in the flow graph.');
      }
      const id = uuidv7();
      const node: FlowNode = {
        id,
        type: COMPONENT_NODE_TYPE,
        position: args.position,
        data: { componentId: args.componentId, ...(args.initialConfig ?? {}) },
      };
      ctx.workingFlowData!.nodes.push(node);
      return { vertexId: id };
    }),
};

// Build a model-actionable error for unknown componentId. Includes up to 5
// fuzzy-matched suggestions from the catalog so the model can self-correct
// to a real component on the next iteration instead of retrying the same
// invented id. Tracker entry #24 sub-A.
export function unknownComponentError(invented: string, manifests: ReadonlyArray<{ componentId: string; displayName?: string }>): string {
  const tokens = invented
    .toLowerCase()
    .split(/[._\-\s]+/)
    .filter((t) => t.length > 1);
  // Score each manifest by how many of the invented id's tokens appear in
  // its componentId or displayName. Ties broken alphabetically.
  const scored: Array<{ id: string; score: number }> = [];
  for (const m of manifests) {
    const hay = `${m.componentId.toLowerCase()} ${(m.displayName ?? '').toLowerCase()}`;
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 1;
    }
    if (score > 0) scored.push({ id: m.componentId, score });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const suggestions = scored.slice(0, 5).map((s) => s.id);
  const suggestionLine = suggestions.length > 0 ? ` Did you mean one of: [${suggestions.join(', ')}]?` : ' (No similar components found — call search_components with a different query, or tell the user the requested component does not exist.)';
  return `unknown componentId: ${invented}.${suggestionLine}`;
}
