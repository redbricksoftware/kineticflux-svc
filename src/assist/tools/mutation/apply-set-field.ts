import { Logger } from '@nestjs/common';
import { DataMapperConfigDTO, FlowNode, type InputDefinitionDTO, InputTypeENUM } from '@kineticflux/shared-dto';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError as ClassValidationError } from 'class-validator';
import { holdsWrittenCredential } from '@kineticflux/shared-dto/templates/writtenCredential';
import { hideSecretsInField, holdsConnection, holdsSentinel } from './config-secrets.js';
import { deepScanForSecret, SECRET_REDACTION_SENTINEL } from './secret-pattern-detector.js';
import { effectiveDropdownAllowed, type WiredInputs, wiredInputsOf } from '../../../flows/services/activeInputs.js';
import type { AssistToolContext, AssistToolWorkingFlowData } from '../types.js';

const logger = new Logger('ApplySetField');

/**
 * SVC-BUG-188: shape of an existing secretRefId (a v7 UUID). The general UUID
 * pattern matches every version, including the uuidv7 SecretRef PKs. Used to
 * reject a bare non-UUID string on a SECRET field before it is persisted as a
 * dangling secretRefId. Mirrors the `z.string().uuid()` guard the connector
 * tools use.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Flatten class-validator errors into "path: message" lines for model-actionable feedback. */
function flattenConfigErrors(errs: ClassValidationError[], parentPath = ''): string[] {
  const out: string[] = [];
  for (const e of errs) {
    const path = parentPath ? `${parentPath}.${e.property}` : e.property;
    if (e.constraints) for (const msg of Object.values(e.constraints)) out.push(`${path}: ${msg}`);
    if (e.children && e.children.length > 0) out.push(...flattenConfigErrors(e.children, path));
  }
  return out;
}

/**
 * Validate a DATA_MAPPER_CONFIG value against DataMapperConfigDTO at set_field_value
 * time so the model gets immediate, field-level feedback and can self-correct in the
 * SAME turn. Without this, a malformed config only fails at the end-of-turn persist
 * (FlowGraphValidator.validateComponentConfig) as a fatal dispatch_error that aborts
 * the whole build with no chance to retry. Mirrors that validator's check exactly.
 */
function validateDataMapperConfig(fieldName: string, value: unknown): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`field "${fieldName}" expects a DataMapperConfigDTO object (keys: mode, source, target, mappings[], dynamicFields[], outputMode, errorMode, cacheMode); got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
  }
  const errs = validateSync(plainToInstance(DataMapperConfigDTO, value), { stopAtFirstError: false });
  if (errs.length === 0) return;
  const flat = flattenConfigErrors(errs).slice(0, 15);
  throw new Error(`field "${fieldName}" is not a valid DataMapperConfigDTO — fix and call again:\n${flat.map((f) => `- ${f}`).join('\n')}`);
}

interface ManifestInput {
  name: string;
  type: InputTypeENUM;
  options?: readonly string[];
  dependsOn?: readonly string[];
}
interface ManifestEntry {
  componentId: string;
  inputs: ManifestInput[];
}
interface ComponentsLike {
  listManifests: () => ManifestEntry[];
}

/** The ids of secrets, by the name of their variable: {@link secretIdsIn}. */
export type SecretIds = ReadonlyMap<string, string>;

/** The ids of the secrets that these values name by `{ variableName }`, for {@link applySetField}. */
export async function secretIdsIn(values: readonly unknown[], ctx: Pick<AssistToolContext, 'organizationId' | 'services'>): Promise<SecretIds> {
  const names = [...new Set(values.filter(isVarRef).map((v) => v.variableName))];
  if (names.length === 0) return new Map();
  return (ctx.services.secretRefs as { idsForFlowsByName: (organizationId: string, names: string[]) => Promise<SecretIds> }).idsForFlowsByName(ctx.organizationId, names);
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
function reconcileToManifest(input: ManifestInput, fieldName: string, value: unknown, data: Record<string, unknown>, inputs: readonly ManifestInput[], wired: WiredInputs, secretIds: SecretIds): unknown {
  // VarRef: only valid for SECRET / SECRET_FILE; reject elsewhere so a raw
  // secret reference doesn't leak into a non-secret field.
  if (isVarRef(value)) {
    if (input.type === InputTypeENUM.SECRET || input.type === InputTypeENUM.SECRET_FILE) {
      // The save, the publish and the run know a secret only by its id (svc-015-08).
      const secretRefId = secretIds.get(value.variableName);
      if (secretRefId) return secretRefId;
      throw new Error(`field "${fieldName}": there is no secret "${value.variableName}" that a flow can use. See list_user_variables, or ask the user for the value with request_user_input (kind: secret).`);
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
        // SVC-BUG-188: the ONLY legitimate bare string here is an existing
        // secretRefId (a UUID). Any other string (a typo, a raw credential like
        // "hunter2", a plain value) is NOT a secretRefId — persisting it writes a
        // dangling ref that fails far downstream at validateSecretBindings
        // (`In(ids)` against the @PrimaryUuidV7Column → Postgres 22P02). In the
        // Assist path that 22P02 is swallowed as a misleading "transient error"
        // and WEDGES the draft (every later persist fails), and the raw string
        // also replays to the model. Reject a non-UUID shape here with a
        // model-actionable message so the model self-corrects in the same turn.
        if (!UUID_RE.test(value)) {
          throw new Error(`field "${fieldName}" expects a secretRefId (UUID) or a { "variableName": "..." } reference; got a bare string that is neither. Use request_user_input with kind: secret to capture a new secret value.`);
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
      // null: the vendor's list is loaded when the user opens the dropdown, so any name can be right.
      const options = effectiveDropdownAllowed(input as InputDefinitionDTO, data, inputs as readonly InputDefinitionDTO[], wired);
      const isOption = (v: string) => (options ? options.includes(v) : v.trim() !== '');
      if (typeof value === 'string' && isOption(value)) return value;
      if ((typeof value === 'number' || typeof value === 'boolean') && isOption(String(value))) {
        const coerced = String(value);
        logger.warn(`coerced ${typeof value} → string option for field "${fieldName}" (raw=${JSON.stringify(value)})`);
        return coerced;
      }
      const given = (input.dependsOn ?? []).slice(0, 1).map((dep) => ` for ${dep}=${JSON.stringify(data[dep] ?? null)} (set "${dep}" first if it is to change)`);
      throw new Error(`field "${fieldName}" expects ${options ? `one of [${options.join(', ')}]` : 'a name'}${given.join('')}; got ${JSON.stringify(value)}`);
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

/**
 * Apply a single field set to the in-memory working flow, reconciled against the
 * component manifest. Shared by `set_field_value` and `propose_flow_fix` so a fix
 * applies changes identically to a manual set. Throws (surfaced upstream as a
 * tool_error) on a secret-shaped value, unknown vertex, unknown field, or type
 * mismatch. Mutates `workingFlowData` in place.
 */
export function applySetField(workingFlowData: AssistToolWorkingFlowData, components: unknown, args: { vertexId: string; fieldName: string; value: unknown }, secretIds: SecretIds = new Map()): { applied: true } {
  const node = workingFlowData.nodes.find((n: FlowNode) => n.id === args.vertexId);
  if (!node) throw new Error(`vertex not found: ${args.vertexId}`);
  const data = node.data as Record<string, unknown>;
  const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;
  const manifests = (components as ComponentsLike).listManifests();
  const manifest = manifests.find((m) => m.componentId === componentId);
  if (!manifest) throw new Error(`no manifest found for componentId: ${componentId ?? '(unknown)'}`);
  const inputDef = manifest.inputs.find((i) => i.name === args.fieldName);
  if (!inputDef) {
    const knownInputs = manifest.inputs.map((i) => {
      const dn = (i as { displayName?: string }).displayName;
      return dn ? `${i.name} ("${dn}")` : i.name;
    });
    throw new Error(`field not in manifest: "${args.fieldName}" is not a valid input for ${componentId}. Known inputs: ${knownInputs.join(', ')}`);
  }
  // SVC-SEC-152: the whole value, because the secret can stand inside an object or a list, e.g. in a
  // header map. Before the type check, whose message repeats the value.
  const isSecretInput = inputDef.type === InputTypeENUM.SECRET || inputDef.type === InputTypeENUM.SECRET_FILE;
  if (!isSecretInput && !holdsConnection(inputDef, args.value) && holdsWrittenCredential(inputDef.name, args.value)) {
    throw new Error(`"${args.fieldName}" holds a credential. Ask the user to type it into this field of the step: it must not pass through this conversation.`);
  }
  if (isSecretInput ? deepScanForSecret(args.value) : hideSecretsInField(inputDef, args.value).found) {
    throw new Error('Value looks like a secret. Use request_user_input with kind: secret to capture this value via the encrypted form path.');
  }
  if (holdsSentinel(args.value)) {
    throw new Error(`${SECRET_REDACTION_SENTINEL} stands for a value that is hidden from you. Leave the field as it is, or ask the user for the value.`);
  }
  const reconciled = reconcileToManifest(inputDef, args.fieldName, args.value, data, manifest.inputs, wiredInputsOf(workingFlowData, node.id), secretIds);
  // DATA_MAPPER_CONFIG: validate the full config shape now (not just at end-of-turn
  // persist) so a malformed config surfaces as a recoverable tool_error this turn.
  if (inputDef.type === InputTypeENUM.DATA_MAPPER_CONFIG) {
    validateDataMapperConfig(args.fieldName, reconciled);
  }
  data[args.fieldName] = reconciled;
  return { applied: true };
}

/** The fields of a config, each after the fields that decide which values it can have (`model` after `provider`). */
export function dependenciesFirst(config: Record<string, unknown>, inputs: ReadonlyArray<{ name: string; dependsOn?: readonly string[] }>): Array<[string, unknown]> {
  const ordered = new Set<string>();
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (seen.has(name) || !Object.hasOwn(config, name)) return;
    seen.add(name);
    inputs.find((i) => i.name === name)?.dependsOn?.forEach(add);
    ordered.add(name);
  };
  Object.keys(config).forEach(add);
  return [...ordered].map((name) => [name, config[name]]);
}

/**
 * LOW-1: returns true if ANY of a propose_flow_fix's set_field changes targets a
 * CONNECTOR_INSTANCE-typed input — i.e. the fix would REBIND the flow to a
 * different connector instance. Such a rebind is deliberately EXCLUDED from the
 * autonomous auto-apply bypass (it still applies via the normal confirmation
 * card): even though the value is a non-secret, org-owned UUID, silently
 * repointing a flow's connector under a blanket "fix this flow" consent is a
 * semantic change the user should see. Resolution mirrors applySetField
 * (vertex → componentId → manifest input). Fail-safe: a malformed change, an
 * unknown vertex/component/field, or a components service without a usable
 * manifest returns false here — it is NOT classified as a connector rebind
 * (applySetField will reject a truly-bad change on apply). Accepts the raw tool
 * args (like isSafeAutoApplyFix) so the gate can call both off the same value.
 */
export function fixRebindsConnectorInstance(args: unknown, workingFlowData: AssistToolWorkingFlowData, components: unknown): boolean {
  const changes = (args as { changes?: Array<{ vertexId?: unknown; fieldName?: unknown }> } | null)?.changes;
  if (!Array.isArray(changes) || changes.length === 0) return false;
  let manifests: ManifestEntry[];
  try {
    manifests = (components as ComponentsLike).listManifests();
  } catch {
    return false;
  }
  if (!Array.isArray(manifests)) return false;
  return changes.some((c) => {
    const vertexId = typeof c?.vertexId === 'string' ? c.vertexId : undefined;
    const fieldName = typeof c?.fieldName === 'string' ? c.fieldName : undefined;
    if (!vertexId || !fieldName) return false;
    const node = workingFlowData.nodes.find((n: FlowNode) => n.id === vertexId);
    if (!node) return false;
    const data = node.data as Record<string, unknown>;
    const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;
    const manifest = manifests.find((m) => m.componentId === componentId);
    const inputDef = manifest?.inputs.find((i) => i.name === fieldName);
    return inputDef?.type === InputTypeENUM.CONNECTOR_INSTANCE;
  });
}

/**
 * svc-05-F2: returns true if ANY of a propose_flow_fix's set_field changes
 * targets a SECRET or SECRET_FILE-typed input. Such changes are EXCLUDED from
 * the autonomous auto-apply bypass so they still present a confirmation card
 * to the user — matching the tool's stated contract ("non-secret fields only"
 * auto-apply).
 *
 * Fail-CLOSED contract: if the vertex OR component cannot be resolved, returns
 * true (blocks auto-apply). This is the safe default — a change whose target
 * cannot be type-checked must not auto-apply silently. A known non-secret field
 * (vertex found, component found, field found, type ≠ SECRET/SECRET_FILE)
 * returns false so normal auto-apply is unaffected. The only remaining
 * fail-open case is an unknown fieldName on an otherwise-known component:
 * applySetField will reject that change anyway, so blocking here is redundant
 * but returning false avoids a spurious confirmation card for a change that
 * will error regardless.
 */
export function fixTargetsSecretField(args: unknown, workingFlowData: AssistToolWorkingFlowData, components: unknown): boolean {
  const changes = (args as { changes?: Array<{ vertexId?: unknown; fieldName?: unknown }> } | null)?.changes;
  if (!Array.isArray(changes) || changes.length === 0) return false;
  let manifests: ManifestEntry[];
  try {
    manifests = (components as ComponentsLike).listManifests();
  } catch {
    // Cannot enumerate manifests — fail-closed: block auto-apply.
    return true;
  }
  if (!Array.isArray(manifests)) return true;
  return changes.some((c) => {
    const vertexId = typeof c?.vertexId === 'string' ? c.vertexId : undefined;
    const fieldName = typeof c?.fieldName === 'string' ? c.fieldName : undefined;
    if (!vertexId || !fieldName) return false;
    const node = workingFlowData.nodes.find((n: FlowNode) => n.id === vertexId);
    // Vertex not found — fail-closed: block auto-apply.
    if (!node) return true;
    const data = node.data as Record<string, unknown>;
    const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;
    const manifest = manifests.find((m) => m.componentId === componentId);
    // Component manifest not found — fail-closed: block auto-apply.
    if (!manifest) return true;
    const inputDef = manifest.inputs.find((i) => i.name === fieldName);
    // Unknown field on a known component: applySetField will reject it anyway;
    // return false here so we don't show a redundant confirmation card.
    if (!inputDef) return false;
    return inputDef.type === InputTypeENUM.SECRET || inputDef.type === InputTypeENUM.SECRET_FILE;
  });
}
