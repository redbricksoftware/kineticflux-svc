import {
  LOCKED_INPUT_TYPES,
  RESERVED_NODE_DATA_KEYS,
  VERTEX_SAMPLE_OUTPUTS_KEY,
  containsNestedSecret,
  isServerAuthoritativeStrip,
  scrubVertexSamplesForTemplate,
  type ComponentManifestDTO,
  type FlowNode,
  type TemplateFieldKind,
} from '@kineticflux/shared-dto';
import { holdsWrittenCredential } from '@kineticflux/shared-dto/templates/writtenCredential';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import { looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';

// ── FLAT node-data secret classification (SVC-SEC-146) ───────────────────────
//
// A component's saved field value lives FLAT at `node.data[fieldName]` — a
// sibling key of `componentId`. There is NO `node.data.node.template` (the old
// blanker read that phantom langflow shape and no-op'd on every real node).
//
// The load-bearing gate is the component MANIFEST input TYPE: a bound SECRET
// field stores a BARE `secretRefId` UUID at `node.data[fieldName]`, and a
// canonical UUID is deliberately EXEMPTED by `looksLikeSecret` — so the VALUE
// can never reveal that the field is a secret. Only `manifest.inputs[].type`
// can. Keying off the manifest is the fix, not polish.
//
// This module is the SINGLE svc definition of the classification so every svc
// consumer — publish-time `applyBlanking`, and the serve/clone-time backstop
// `blankSecretFieldsForServe` (below, used by the catalog/detail serve mappers'
// services AND by `FlowGraphValidator.sanitizeForTemplate`) — cannot drift. The
// classification PRIMITIVES themselves now come from shared-dto
// (`templates/templateFieldClassification.ts`), which both svc and the web review
// scanner (`web/src/modals/shared/scanFields.ts`) import — the earlier
// hand-duplicated copies are gone (SVC-SEC-146 / WEB-SEC-170, closed out by
// SVC-SEC-171/172).

/** A credential, or a text with one in it: headers as JSON, a form body, a command (svc-955-01). */
const holdsSecret = (text: string): boolean => looksLikeSecret(text) || hideSecretsInValue(text, undefined, true) !== text;

export type { TemplateFieldKind };
export { RESERVED_NODE_DATA_KEYS };

/**
 * Classify a single FLAT field value `node.data[fieldName]`.
 *
 *  - SECRET_LOCKED — manifest input type ∈ {SECRET, SECRET_FILE,
 *    CONNECTOR_INSTANCE}. Always blanked, server-authoritative.
 *  - SECRET_SUSPECTED — not locked, but the input is named like a credential
 *    (runner-202-01), or the value looks like a raw credential —
 *    either the string itself, or something NESTED inside an object/array value
 *    (SVC-SEC-172). Blanked by default; defense-in-depth for a secret pasted
 *    into a plain-text field or dropped into a headers/table config.
 *  - CAPTURED_SAMPLE — `__sampleOutputs` carrying CAPTURED_RUN entries
 *    (SVC-SEC-171). The captured entries are stripped; hand-authored ones stay.
 *  - OPTIONAL — everything else.
 *
 * The manifest input TYPE is the primary gate; the content heuristic is the
 * fail-safe for plain-string secrets and for nodes whose componentId has no
 * manifest (unknown component → `manifest === undefined` → type gate can't
 * fire, so secret-shaped strings are still caught).
 */
export function classifyTemplateField(manifest: ComponentManifestDTO | undefined, fieldName: string, value: unknown): TemplateFieldKind {
  const input = manifest?.inputs.find((i) => i.name === fieldName);
  if (input && LOCKED_INPUT_TYPES.has(input.type)) return 'SECRET_LOCKED';
  // Text inputs that hold a credential all the same, such as the `verifyToken` of a trigger. `pageToken` and `projectKey` are none.
  // Also when the manifest does not know the input, or the component is gone (svc-941-02).
  if (holdsWrittenCredential(fieldName, value)) return 'SECRET_SUSPECTED';
  // The sample key is scanned as sample data, never as a config value — a plain
  // secret scan would delete the whole key and take the legitimate hand-authored
  // samples with it.
  if (fieldName === VERTEX_SAMPLE_OUTPUTS_KEY) {
    const { retained, changed } = scrubVertexSamplesForTemplate(value);
    // A hand-authored sample can still have a credential pasted into it; if so
    // the field is a secret, not merely a captured-sample field.
    if (retained.length > 0 && containsNestedSecret(retained, holdsSecret)) return 'SECRET_SUSPECTED';
    return changed ? 'CAPTURED_SAMPLE' : 'OPTIONAL';
  }
  // Handles strings AND object/array values (DATA, TABLE, DATA_MAPPER_CONFIG,
  // JSON_SCHEMA) — for a string this is exactly `holdsSecret`.
  if (containsNestedSecret(value, holdsSecret)) return 'SECRET_SUSPECTED';
  return 'OPTIONAL';
}

/** What the blankers must do with one `node.data` entry. */
export type TemplateFieldAction = { op: 'keep' } | { op: 'delete' } | { op: 'replace'; value: unknown };

/**
 * The single per-field decision shared by publish-time `applyBlanking` and the
 * serve/clone backstop `blankSecretFieldsForServe`, so the two cannot diverge.
 *
 * `optedIn` is the publisher's explicit "blank this too" choice; it is ignored
 * for reserved framework keys and is additive to (never able to override) the
 * server-authoritative strips.
 */
export function templateFieldAction(manifest: ComponentManifestDTO | undefined, fieldName: string, value: unknown, optedIn: boolean): TemplateFieldAction {
  if (RESERVED_NODE_DATA_KEYS.has(fieldName)) return { op: 'keep' };
  const kind = classifyTemplateField(manifest, fieldName, value);
  if (kind === 'CAPTURED_SAMPLE') {
    // Opting in blanks the samples wholesale; otherwise keep only the
    // hand-authored entries. An empty result drops the key, which restores the
    // installer's own manifest samples via `effectiveSamples()`.
    if (optedIn) return { op: 'delete' };
    const { retained } = scrubVertexSamplesForTemplate(value);
    return retained.length === 0 ? { op: 'delete' } : { op: 'replace', value: retained };
  }
  if (isServerAuthoritativeStrip(kind) || optedIn) return { op: 'delete' };
  return { op: 'keep' };
}

/**
 * SERVE / CLONE backstop (SVC-SEC-146 follow-up). Returns a copy of `nodes`
 * with every SERVER-AUTHORITATIVE secret field DELETED — manifest input type
 * SECRET / SECRET_FILE / CONNECTOR_INSTANCE, or a plain-string value that looks
 * like a raw credential (see {@link classifyTemplateField}). There is NO client
 * opt-in set: this is exactly the union-free subset that
 * `applyBlanking(nodes, [], manifestById)` produces, factored out so it can also
 * run at the OTHER boundaries a STORED template graph crosses.
 *
 * WHY it exists separately from publish-time `applyBlanking`: publish blanks a
 * flow graph AS IT BECOMES a template (honouring the publisher's `blankedFields`
 * opt-in). This runs at every SERVE of a stored template (catalog/detail mappers
 * via their services, Assist `apply_template`) and at every INSTALL/clone
 * (`FlowGraphValidator.sanitizeForTemplate`). A template row written BEFORE the
 * publish-time blanker was fixed still carries secrets at rest; the publish fix
 * alone does nothing for those historical rows. This backstop strips them on the
 * way OUT and on the way INTO a new org's flow, so a pre-fix template cannot
 * leak a bound `secretRefId`, a dangling CONNECTOR_INSTANCE binding, or a
 * secret-shaped plain-text value cross-org.
 *
 * Pure / non-mutating on the input. A node is returned by identity when nothing
 * is blanked (no needless `data:{}` churn on secret-free nodes). Reserved
 * framework keys (`componentId`, `componentVersion`, `errorPolicy`) are never
 * touched. Nodes whose `componentId` has no manifest still get the content
 * heuristic (the type gate simply can't fire).
 *
 * SVC-SEC-171: also scrubs CAPTURED_RUN entries out of `__sampleOutputs`. That
 * one is a value REWRITE rather than a key delete — hand-authored samples are
 * kept — so a template row written before this fix still sheds its captured run
 * data on the way out and on the way into a new org's flow.
 */
export function blankSecretFieldsForServe(nodes: FlowNode[], manifestById: ReadonlyMap<string, ComponentManifestDTO>): FlowNode[] {
  return nodes.map((node) => {
    const rawData = (node.data ?? {}) as Record<string, unknown>;
    const componentId = typeof rawData.componentId === 'string' ? rawData.componentId : undefined;
    const manifest = componentId ? manifestById.get(componentId) : undefined;
    let data: Record<string, unknown> | undefined;
    for (const [fieldName, value] of Object.entries(rawData)) {
      const action = templateFieldAction(manifest, fieldName, value, false);
      if (action.op === 'keep') continue;
      data ??= { ...rawData };
      if (action.op === 'delete') delete data[fieldName];
      else data[fieldName] = action.value;
    }
    return data === undefined ? node : { ...node, data };
  });
}
