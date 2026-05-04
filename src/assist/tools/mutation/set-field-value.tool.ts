import { z } from 'zod';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types';
import { looksLikeSecret } from './secret-pattern-detector';

const VarRef = z.object({ variableName: z.string().min(1) }).strict();
const Input = z
  .object({
    vertexId: z.string().min(1),
    fieldName: z.string().min(1),
    value: z.union([z.string(), z.number(), z.boolean(), z.null(), VarRef, z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  })
  .strict();
const Output = z.object({ applied: z.boolean() });

export const setFieldValueTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.SET_FIELD_VALUE,
  description: 'Set one input field on a vertex in the working flow. For secret fields, the value MUST be a { variableName } reference returned by request_user_input. NEVER pass a raw secret string here — it will be rejected.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    if (typeof args.value === 'string' && looksLikeSecret(args.value)) {
      throw new Error('Value looks like a secret. Use request_user_input with kind: secret to capture this value via the encrypted form path.');
    }
    const verts = ctx.workingFlowData.vertices as Array<{ id: string; componentId?: string; data?: { config?: Record<string, unknown> } }>;
    const vertex = verts.find((v) => v.id === args.vertexId);
    if (!vertex) throw new Error(`vertex not found: ${args.vertexId}`);

    // Validate the field name against the component manifest so a misbehaving
    // model cannot invent keys that the runner silently ignores.
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; inputs: Array<{ name: string }> }> }).listManifests();
    const manifest = manifests.find((m) => m.componentId === vertex.componentId);
    if (!manifest) {
      throw new Error(`no manifest found for componentId: ${vertex.componentId ?? '(unknown)'}`);
    }
    const knownInputNames = manifest.inputs.map((i) => i.name);
    if (!knownInputNames.includes(args.fieldName)) {
      throw new Error(`field not in manifest: "${args.fieldName}" is not a valid input for ${vertex.componentId}. Known inputs: ${knownInputNames.join(', ')}`);
    }

    if (!vertex.data) vertex.data = { config: {} };
    if (!vertex.data.config) vertex.data.config = {};
    vertex.data.config[args.fieldName] = args.value;
    return { applied: true };
  },
};
