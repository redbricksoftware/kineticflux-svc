import { InputTypeENUM, type ComponentManifestDTO } from '@kineticflux/shared-dto';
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
// This module is the SINGLE definition of the classification so the two svc
// consumers (publish-time `applyBlanking`, clone-time `sanitizeForTemplate`)
// cannot drift. The web review scanner (`web/src/modals/shared/scanFields.ts`)
// re-implements the IDENTICAL predicate — web cannot import svc code, so the
// two must be kept in lockstep by hand + parity tests (SVC-SEC-146 / WEB-SEC-170).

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
 * SECRET / SECRET_FILE input names for a manifest — the clone path
 * (`FlowGraphValidator.sanitizeForTemplate`) strips exactly these. Shared so
 * the clone-sanitize and publish-blank paths cannot drift on the secret-type
 * list. CONNECTOR_INSTANCE is intentionally NOT included here: cloning a flow
 * FROM a template keeps the (already-blanked) binding shape, whereas publishing
 * a template strips it via {@link classifyTemplateField}.
 */
export function secretRefInputNames(manifest: ComponentManifestDTO): string[] {
  return manifest.inputs.filter((i) => i.type === InputTypeENUM.SECRET || i.type === InputTypeENUM.SECRET_FILE).map((i) => i.name);
}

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
