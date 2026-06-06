import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { AssistToolNameENUM, FlowNode, InputTypeENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';
import { looksLikeSecret } from './secret-pattern-detector.js';

const logger = new Logger('SetFieldValueTool');

const VarRef = z.object({ variableName: z.string().min(1) }).strict();
const Input = z
  .object({
    vertexId: vertexIdString(),
    fieldName: z.string().min(1),
    value: z.union([z.string(), z.number(), z.boolean(), z.null(), VarRef, z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  })
  .strict();
const Output = z.object({ applied: z.boolean() });

// Manifest input shape we actually need at runtime — the registry erases the
// concrete type via `unknown`, so we project it locally rather than reaching
// for the full InputDefinitionDTO union.
interface ManifestInput {
  name: string;
  type: InputTypeENUM;
  options?: readonly string[];
}

interface ManifestEntry {
  componentId: string;
  inputs: ManifestInput[];
}

function isVarRef(v: unknown): v is { variableName: string } {
  return typeof v === 'object' && v !== null && typeof (v as { variableName?: unknown }).variableName === 'string';
}

/**
 * Reconcile a value coming from the LLM against the manifest's declared input
 * type. Returns either a coerced value or throws a tool_error explaining the
 * mismatch (caught upstream and surfaced back to the model so it can retry).
 *
 * Coercion is intentionally narrow — only the common LLM type goofs
 * (number↔string, "true"/"false"↔boolean) — to keep silent rewrites visible.
 */
function reconcileToManifest(input: ManifestInput, fieldName: string, value: unknown): unknown {
  // VarRef: only valid for SECRET / SECRET_FILE; reject elsewhere so a raw
  // secret reference doesn't leak into a non-secret field.
  if (isVarRef(value)) {
    if (input.type === InputTypeENUM.SECRET || input.type === InputTypeENUM.SECRET_FILE) {
      return value;
    }
    throw new Error(`field "${fieldName}" expects type ${input.type}; got a { variableName } reference (only valid for SECRET / SECRET_FILE inputs)`);
  }

  switch (input.type) {
    case InputTypeENUM.STRING:
    case InputTypeENUM.MULTILINE_STRING: {
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') {
        const coerced = String(value);
        logger.warn(`coerced ${typeof value} → string for field "${fieldName}" (raw=${JSON.stringify(value)})`);
        return coerced;
      }
      throw new Error(`field "${fieldName}" expects a string; got ${value === null ? 'null' : typeof value}`);
    }
    case InputTypeENUM.SECRET:
    case InputTypeENUM.SECRET_FILE: {
      // After the VarRef branch above, only a bare string would land here. The
      // upstream looksLikeSecret check already rejects raw secret-shaped strings,
      // so a remaining string is presumed to be an existing secretRefId (UUID).
      // Catch the common model mistake of passing a raw "KF_VAR_*" variable
      // name instead of wrapping it in { variableName: "..." } — Postgres
      // would otherwise 22P02 on the UUID cast far downstream.
      if (typeof value === 'string') {
        if (value.startsWith('KF_VAR_')) {
          throw new Error(`field "${fieldName}" got a bare variable-name string "${value}"; wrap it as { "variableName": "${value}" } (returned by request_user_input)`);
        }
        return value;
      }
      throw new Error(`field "${fieldName}" expects a SECRET reference (use request_user_input with kind: secret); got ${typeof value}`);
    }
    case InputTypeENUM.INTEGER: {
      if (typeof value === 'number' && Number.isInteger(value)) return value;
      if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
        const n = Number.parseInt(value, 10);
        if (Number.isFinite(n)) {
          logger.warn(`coerced string → integer for field "${fieldName}" (raw=${JSON.stringify(value)})`);
          return n;
        }
      }
      throw new Error(`field "${fieldName}" expects an integer; got ${JSON.stringify(value)}`);
    }
    case InputTypeENUM.BOOLEAN: {
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'true') {
          logger.warn(`coerced "true" → boolean true for field "${fieldName}"`);
          return true;
        }
        if (lower === 'false') {
          logger.warn(`coerced "false" → boolean false for field "${fieldName}"`);
          return false;
        }
      }
      throw new Error(`field "${fieldName}" expects a boolean; got ${JSON.stringify(value)}`);
    }
    case InputTypeENUM.DROPDOWN:
    case InputTypeENUM.TAB: {
      const options = input.options ?? [];
      if (typeof value === 'string' && options.includes(value)) return value;
      if ((typeof value === 'number' || typeof value === 'boolean') && options.includes(String(value))) {
        const coerced = String(value);
        logger.warn(`coerced ${typeof value} → string option for field "${fieldName}" (raw=${JSON.stringify(value)})`);
        return coerced;
      }
      throw new Error(`field "${fieldName}" expects one of [${options.join(', ')}]; got ${JSON.stringify(value)}`);
    }
    case InputTypeENUM.MULTISELECT: {
      const options = input.options ?? [];
      if (!Array.isArray(value)) {
        throw new Error(`field "${fieldName}" expects an array of strings from [${options.join(', ')}]; got ${typeof value}`);
      }
      const out: string[] = [];
      for (const item of value) {
        if (typeof item === 'string' && options.includes(item)) {
          out.push(item);
          continue;
        }
        if ((typeof item === 'number' || typeof item === 'boolean') && options.includes(String(item))) {
          out.push(String(item));
          logger.warn(`coerced ${typeof item} → string option in field "${fieldName}" (raw=${JSON.stringify(item)})`);
          continue;
        }
        throw new Error(`field "${fieldName}" item ${JSON.stringify(item)} is not in [${options.join(', ')}]`);
      }
      return out;
    }
    case InputTypeENUM.DATA: {
      // Validator allows null or object (incl. arrays — `typeof [] === 'object'`).
      if (value === null || typeof value === 'object') return value;
      throw new Error(`field "${fieldName}" expects an object/array/null DATA payload; got ${typeof value}`);
    }
    case InputTypeENUM.HANDLE: {
      throw new Error(`field "${fieldName}" is a HANDLE input — connect it via add_edge instead of set_field_value`);
    }
    default:
      // TABLE / DATA_MAPPER_CONFIG / future types — pass through and rely on
      // the downstream validators (e.g. DataMapperConfigDTO via class-validator).
      return value;
  }
}

export const setFieldValueTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.SET_FIELD_VALUE,
  description:
    "Set one input field on a vertex in the working flow. Use the snake_case `name` key from get_component_schema (NOT the displayName) as `fieldName` — call get_component_schema first if you are unsure. The value MUST match the input's declared type from the component manifest (string for STRING, integer for INTEGER, boolean for BOOLEAN, etc.). For SECRET fields, the value MUST be a { variableName } reference returned by request_user_input. For CONNECTOR_INSTANCE-typed inputs, the value must be a UUID returned by list_connector_instances or create_connector_instance or request_user_input. NEVER pass a raw secret string here — it will be rejected.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  // Synchronous validation/mutation wrapped so its many throws surface as
  // rejected Promises (handler contract) without a no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      if (typeof args.value === 'string' && looksLikeSecret(args.value)) {
        throw new Error('Value looks like a secret. Use request_user_input with kind: secret to capture this value via the encrypted form path.');
      }
      const node = ctx.workingFlowData.nodes.find((n: FlowNode) => n.id === args.vertexId);
      if (!node) throw new Error(`vertex not found: ${args.vertexId}`);

      const data = node.data as Record<string, unknown>;
      const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;

      // Validate the field name against the component manifest so a misbehaving
      // model cannot invent keys that the runner silently ignores.
      const manifests = (ctx.services.components as { listManifests: () => ManifestEntry[] }).listManifests();
      const manifest = manifests.find((m) => m.componentId === componentId);
      if (!manifest) {
        throw new Error(`no manifest found for componentId: ${componentId ?? '(unknown)'}`);
      }
      const inputDef = manifest.inputs.find((i) => i.name === args.fieldName);
      if (!inputDef) {
        const knownInputs = manifest.inputs.map((i) => {
          const dn = (i as { displayName?: string }).displayName;
          return dn ? `${i.name} ("${dn}")` : i.name;
        });
        throw new Error(`field not in manifest: "${args.fieldName}" is not a valid input for ${componentId}. Known inputs: ${knownInputs.join(', ')}`);
      }

      // Reconcile against the manifest's declared input type — coerce primitive
      // mismatches, reject incompatible shapes with a clear tool_error.
      const reconciled = reconcileToManifest(inputDef, args.fieldName, args.value);

      data[args.fieldName] = reconciled;
      return { applied: true };
    }),
};
