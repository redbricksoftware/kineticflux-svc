import { parseTemplate } from '@kineticflux/shared-dto/template-expressions/parser';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite leading `{{<ref>…}}` node-alias tokens to their assigned UUIDs within
 * a single string. Operates on the ORIGINAL string by splicing each ref span
 * (offset + raw) right-to-left, so non-template text is never touched and only
 * the leading nodeId of a ref is replaced (a ref name inside a default('…') arg
 * is left alone). Malformed templates are returned unchanged — the publish-time
 * validator reports those.
 */
function rewriteRefsInString(str: string, refToId: ReadonlyMap<string, string>): string {
  if (!str.includes('{{')) return str;
  const parsed = parseTemplate(str);
  if (!parsed.ok) return str;
  const refs = parsed.segments.filter(
    (s): s is Extract<typeof s, { kind: 'ref' }> => s.kind === 'ref' && refToId.has(s.nodeId),
  );
  let result = str;
  for (let i = refs.length - 1; i >= 0; i--) {
    const seg = refs[i];
    const uuid = refToId.get(seg.nodeId)!;
    const newRaw = seg.raw.replace(new RegExp('^(\\{\\{\\s*)' + escapeRegExp(seg.nodeId)), `$1${uuid}`);
    result = result.slice(0, seg.offset) + newRaw + result.slice(seg.offset + seg.raw.length);
  }
  return result;
}

/**
 * Deep-walk a generate_flow field-config value, rewriting plan `ref` aliases
 * found inside `{{…}}` template strings to their minted UUIDs. Strings are
 * rewritten; arrays/objects recursed; everything else returned as-is.
 */
export function rewriteRefsInConfigValue(value: unknown, refToId: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return rewriteRefsInString(value, refToId);
  if (Array.isArray(value)) return value.map((v) => rewriteRefsInConfigValue(v, refToId));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = rewriteRefsInConfigValue(v, refToId);
    return out;
  }
  return value;
}
