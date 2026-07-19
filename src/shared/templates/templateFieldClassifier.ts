import { InputTypeENUM, type ComponentManifestDTO, type FlowNode } from '@kineticflux/shared-dto';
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
// This module is the SINGLE definition of the classification so every svc
// consumer — publish-time `applyBlanking`, and the serve/clone-time backstop
// `blankSecretFieldsForServe` (below, used by the catalog/detail serve mappers'
// services AND by `FlowGraphValidator.sanitizeForTemplate`) — cannot drift. The
// web review scanner (`web/src/modals/shared/scanFields.ts`) re-implements the
// IDENTICAL predicate — web cannot import svc code, so the two must be kept in
// lockstep by hand + parity tests (SVC-SEC-146 / WEB-SEC-170).

/** Keys on `node.data` that are framework metadata, never component inputs. */
export const RESERVED_NODE_DATA_KEYS: ReadonlySet<string> = new Set(['componentId', 'componentVersion', 'errorPolicy']);

/**
 * Manifest input types whose stored value MUST NOT ship in a shared template:
 *  - SECRET / SECRET_FILE — hold a bare `secretRefId` (org-scoped Vault ref,
 *    leak-prone + useless cross-org).
 *  - CONNECTOR_INSTANCE — holds an org-specific connector-instance id the
 *    installer must re-pick; carrying it cross-org is a dangling binding
 *    (decision ACCEPTED: blank at publish — SEC-084/146).
 * All three are stripped at publish.
 */
const LOCKED_INPUT_TYPES: ReadonlySet<InputTypeENUM> = new Set([InputTypeENUM.SECRET, InputTypeENUM.SECRET_FILE, InputTypeENUM.CONNECTOR_INSTANCE]);

export type TemplateFieldKind = 'SECRET_LOCKED' | 'SECRET_SUSPECTED' | 'OPTIONAL';

/**
 * Classify a single FLAT field value `node.data[fieldName]`.
 *
 *  - SECRET_LOCKED — manifest input type ∈ {SECRET, SECRET_FILE,
 *    CONNECTOR_INSTANCE}. Always blanked, server-authoritative.
 *  - SECRET_SUSPECTED — not locked, but the string value looks like a raw
 *    credential (`looksLikeSecret`). Blanked by default; defense-in-depth for a
 *    secret pasted into a plain-text field.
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
  if (typeof value === 'string' && looksLikeSecret(value)) return 'SECRET_SUSPECTED';
  return 'OPTIONAL';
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
 */
export function blankSecretFieldsForServe(nodes: FlowNode[], manifestById: ReadonlyMap<string, ComponentManifestDTO>): FlowNode[] {
  return nodes.map((node) => {
    const rawData = (node.data ?? {}) as Record<string, unknown>;
    const componentId = typeof rawData.componentId === 'string' ? rawData.componentId : undefined;
    const manifest = componentId ? manifestById.get(componentId) : undefined;
    let data: Record<string, unknown> | undefined;
    for (const [fieldName, value] of Object.entries(rawData)) {
      if (RESERVED_NODE_DATA_KEYS.has(fieldName)) continue;
      const kind = classifyTemplateField(manifest, fieldName, value);
      if (kind === 'SECRET_LOCKED' || kind === 'SECRET_SUSPECTED') {
        data ??= { ...rawData };
        delete data[fieldName];
      }
    }
    return data === undefined ? node : { ...node, data };
  });
}
