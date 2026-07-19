import type { BlankedFieldDTO, ComponentManifestDTO, FlowNode } from '@kineticflux/shared-dto';
import { RESERVED_NODE_DATA_KEYS, classifyTemplateField } from '../../shared/templates/templateFieldClassifier.js';

// Compound key for the client-supplied opt-in set (nodeId + fieldName),
// NUL-separated so a nodeId or fieldName can never glue into an adjacent key.
const blankKey = (nodeId: string, fieldName: string): string => `${nodeId}\u0000${fieldName}`;

/**
 * Returns a copy of `nodes` with credential + org-specific field values DELETED
 * (SVC-SEC-146). Operates on the FLAT persisted shape `node.data[fieldName]`
 * (a sibling of `componentId`) — the previous implementation read a phantom
 * `node.data.node.template` shape that real graphs never have, so it blanked
 * NOTHING and leaked plaintext secret field values cross-org via templates.
 *
 * A field is blanked when EITHER:
 *  - it is server-authoritative secret (manifest input type SECRET / SECRET_FILE
 *    / CONNECTOR_INSTANCE, or a plain-string value that looks like a raw
 *    credential — see {@link classifyTemplateField}). This holds regardless of
 *    what the client sent, so a leak cannot be re-introduced by omitting a field
 *    from `blankedFields`; or
 *  - the client explicitly opted in via `blankedFields` (union — honours the
 *    user's "blank this too" choice for otherwise-OPTIONAL fields).
 *
 * Blank op = DELETE the key (matches `FlowGraphValidator.sanitizeForTemplate`);
 * the installer's canvas falls back to the manifest default for an absent key.
 *
 * Pure / non-mutating on the input. Reserved framework keys (`componentId`,
 * `componentVersion`, `errorPolicy`) are never touched.
 *
 * @param manifestById  All component manifests keyed by componentId. The
 *   load-bearing gate: a bound secret field stores a bare `secretRefId` UUID
 *   the content heuristic exempts, so only the manifest input TYPE catches it.
 */
export function applyBlanking(nodes: FlowNode[], blankedFields: BlankedFieldDTO[], manifestById: ReadonlyMap<string, ComponentManifestDTO>): FlowNode[] {
  const blankSet = new Set(blankedFields.map((bf) => blankKey(bf.nodeId, bf.fieldName)));
  return nodes.map((node) => {
    const rawData = (node.data ?? {}) as Record<string, unknown>;
    const componentId = typeof rawData.componentId === 'string' ? rawData.componentId : undefined;
    const manifest = componentId ? manifestById.get(componentId) : undefined;
    const data = { ...rawData };
    for (const [fieldName, value] of Object.entries(rawData)) {
      if (RESERVED_NODE_DATA_KEYS.has(fieldName)) continue;
      const kind = classifyTemplateField(manifest, fieldName, value);
      const serverAuthoritative = kind === 'SECRET_LOCKED' || kind === 'SECRET_SUSPECTED';
      if (serverAuthoritative || blankSet.has(blankKey(node.id, fieldName))) {
        delete data[fieldName];
      }
    }
    return { ...node, data };
  });
}
