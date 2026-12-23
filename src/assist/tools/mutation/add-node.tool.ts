import { z } from 'zod';
import { AssistToolNameENUM, FlowNode, PermissionENUM, createDefaultDataMapperConfig, uuidv7 } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { AssistToolDefinition } from '../types.js';
import { isCredentialName } from '@kineticflux/shared-dto/templates/writtenCredential';
import { hideSecretsInField, holdsConnection, holdsSentinel } from './config-secrets.js';
import { applySetField, dependenciesFirst, secretIdsIn } from './apply-set-field.js';
import { deepScanForSecret } from './secret-pattern-detector.js';
import { newStepData } from '../shared/new-step.js';
import { resolveComponentNotesSafely } from '../shared/resolve-component-notes.js';

// Components whose node.data.config is a required structured object at flow-graph
// STRUCTURE validation time. Adding one without a config yields an un-persistable
// draft (INVALID_COMPONENT_CONFIG), which breaks Assist mid-build when it pauses
// for user input before authoring the config. Seed a valid default so the node is
// persistable the moment it is created; the model fills real values later via
// set_field_value. Keyed by componentId → default-config factory (fresh object
// per call — never a shared singleton).
const DEFAULT_CONFIG_BY_COMPONENT_ID: ReadonlyMap<string, () => object> = new Map<string, () => object>([['core.data-mapper', createDefaultDataMapperConfig]]);

const Input = z
  .object({
    componentId: z.string().min(1),
    position: z.object({ x: z.number(), y: z.number() }),
    initialConfig: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const Output = z.object({
  vertexId: z.string(),
  // ASSIST-NOTES-1: the DB-merged aiSystemPromptNotes for the placed component
  // ride back with the result so the model receives the component's authoritative
  // setup instructions the instant it places it — instead of relying on it to
  // volunteer a separate get_component_schema lookup (the root defect). null when
  // the component has no notes (or a transient metadata read failed — placement
  // must still succeed).
  aiSystemPromptNotes: z.string().nullable(),
});

export const addNodeTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.ADD_NODE,
  description: 'Add a new vertex to the working flow. Validate componentId via get_component_schema first. initialConfig: values for the inputs of the component, by the name of the input. Returns the new vertex id.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: async (args, ctx) => {
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string; version?: number; displayName?: string; inputs?: Array<{ name: string; type: unknown; dependsOn?: readonly string[] }> }> }).listManifests();
    const manifest = manifests.find((m) => m.componentId === args.componentId);
    if (!manifest) {
      throw new Error(unknownComponentError(args.componentId, manifests));
    }
    // svc-06-F1: scan initialConfig for secret-shaped values before spreading
    // them onto node.data — matches the defense-in-depth guard applied by
    // create/update_connector_instance (deepScanForSecret) and set_field_value
    // (looksLikeSecret). The model must use request_user_input for secrets.
    // A field that the manifest declares as an ordinary one is judged as such: see config-secrets.ts.
    const isSecret = ([name, value]: [string, unknown]): boolean => {
      const input = manifest.inputs?.find((i) => i.name === name);
      return input && (holdsConnection(input, value) || !isCredentialName(name)) ? hideSecretsInField(input, value).found : deepScanForSecret({ [name]: value });
    };
    if (holdsSentinel(args.initialConfig)) {
      throw new Error('initialConfig contains "[REDACTED]", which stands for a value that is hidden from you. Leave that field out, or ask the user for the value.');
    }
    if (Object.entries(args.initialConfig ?? {}).some(isSecret)) {
      throw new Error('initialConfig contains a secret-shaped value. Use request_user_input to obtain secrets from the user instead of placing them directly in the flow graph.');
    }
    const id = uuidv7();
    const data = newStepData(manifest);
    // Seed a structurally-valid default config for structured-config components
    // (e.g. core.data-mapper) unless the caller already supplied one via
    // initialConfig — an explicit config always wins.
    const defaultConfigFor = DEFAULT_CONFIG_BY_COMPONENT_ID.get(args.componentId);
    if (defaultConfigFor && args.initialConfig?.config === undefined) {
      data.config = defaultConfigFor();
    }
    const node: FlowNode = {
      id,
      type: COMPONENT_NODE_TYPE,
      position: args.position,
      data,
    };
    // As set_field_value would set them, on a graph of their own: with an error nothing is added (svc-015-06).
    const secretIds = await secretIdsIn(Object.values(args.initialConfig ?? {}), ctx);
    const errors: string[] = [];
    for (const [fieldName, value] of dependenciesFirst(args.initialConfig ?? {}, manifest.inputs ?? [])) {
      if (value === undefined) continue;
      try {
        applySetField({ nodes: [node], edges: [] }, ctx.services.components, { vertexId: id, fieldName, value }, secretIds);
      } catch (e) {
        errors.push(`- ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (errors.length > 0) throw new Error(`The node was not added, since its initialConfig is not valid. Correct this and call again:\n${errors.join('\n')}`);
    ctx.workingFlowData!.nodes.push(node);
    // Resolve AFTER the node is committed and via a non-throwing helper so an
    // auxiliary metadata-read failure can never turn a successful placement into
    // a rejected call.
    const aiSystemPromptNotes = await resolveComponentNotesSafely(ctx, args.componentId);
    return { vertexId: id, aiSystemPromptNotes };
  },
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
