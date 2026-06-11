import type { BlankedFieldDTO, FlowNode } from '@kineticflux/shared-dto';

// ── Secret taxonomy (mirrors web/src/modals/shared/scanFields.ts) ────────────
//
// A field is a server-authoritative secret if ANY of:
//   1. _input_type ∈ { SecretStrInput, TextFileSecretInput, MultilineSecretInput }
//   2. password === true
//   3. value (string) starts with "__secretref_"
//   4. value (object/array) RECURSIVELY contains a string starting with "__secretref_"
//
// The recursive rule catches secrets nested inside structured values such as
// HTTP-header maps ({ Authorization: "__secretref_org:bearer-token" }) or
// arrays that mix secret refs with plain strings.

const SECRET_INPUT_TYPES = new Set(['SecretStrInput', 'TextFileSecretInput', 'MultilineSecretInput']);
const SECRET_REF_PREFIX = '__secretref_';

/** Returns true if `v` contains a __secretref_ string anywhere in its tree. */
function containsSecretRef(v: unknown): boolean {
  if (typeof v === 'string') return v.startsWith(SECRET_REF_PREFIX);
  if (Array.isArray(v)) return v.some((el) => containsSecretRef(el));
  if (v !== null && typeof v === 'object') {
    return Object.values(v as Record<string, unknown>).some((child) => containsSecretRef(child));
  }
  return false;
}

/**
 * Returns true when a field config object meets any secret criterion.
 * `cfg` is the per-field object inside `node.data.node.template`.
 */
function isSecretField(cfg: Record<string, unknown>): boolean {
  // 1. Secret input type
  if (typeof cfg._input_type === 'string' && SECRET_INPUT_TYPES.has(cfg._input_type)) return true;
  // 2. password flag
  if (cfg.password === true) return true;
  // 3+4. value contains a secret ref (including recursively inside objects/arrays)
  if (containsSecretRef(cfg.value)) return true;
  return false;
}

/**
 * Returns a deep-enough copy of `nodes` with credential values blanked.
 *
 * Server-authoritative rule (defense-in-depth, web-18-F1): fields that meet
 * any secret criterion — SecretStrInput / TextFileSecretInput /
 * MultilineSecretInput _input_type, password===true, or a __secretref_ value
 * (including recursively inside structured objects/arrays) — are ALWAYS
 * blanked, regardless of what the client sent in `blankedFields`.
 *
 * Additive rule: fields named in `blankedFields` are also blanked (union),
 * so the user-driven opt-in from the browser is still honoured for
 * non-secret fields.
 *
 * Pure / non-mutating on the input.
 */
export function applyBlanking(nodes: FlowNode[], blankedFields: BlankedFieldDTO[]): FlowNode[] {
  const blankSet = new Set(blankedFields.map((bf) => `${bf.nodeId} ${bf.fieldName}`));
  return nodes.map((node) => {
    const data = (
      node as unknown as {
        data?: { node?: { template?: Record<string, unknown> } };
      }
    ).data;
    const template = data?.node?.template;
    if (!template || typeof template !== 'object') return node;
    const newTemplate: Record<string, unknown> = {};
    for (const [fname, fcfg] of Object.entries(template)) {
      if (fcfg && typeof fcfg === 'object') {
        const cfgCopy: Record<string, unknown> = {
          ...(fcfg as Record<string, unknown>),
        };
        if (isSecretField(cfgCopy) || blankSet.has(`${node.id} ${fname}`)) {
          cfgCopy.value = '';
        }
        newTemplate[fname] = cfgCopy;
      } else {
        newTemplate[fname] = fcfg;
      }
    }
    return {
      ...node,
      data: {
        ...(data ?? {}),
        node: {
          ...(data?.node ?? {}),
          template: newTemplate,
        },
      },
    };
  });
}
