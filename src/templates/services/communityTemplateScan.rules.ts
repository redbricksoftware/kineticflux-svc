import { isLiteralHostBlocked } from '@kineticflux/shared-dto/network';
import type { TemplateScanFinding } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import { looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';

export const SCANNER_VERSION = 1;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// Broadened (Fix wave 1, Minor finding) to also catch multi-segment credential
// param names like `client_secret=`, `x-auth-token=`, `basic_auth=` via an
// optional run of `<segment>_`/`<segment>-` prefixes ahead of the core
// sensitive word. `[a-z0-9]+` and the `[_-]` separator are disjoint character
// classes, so the `(?:...)*` group has no ambiguous split points — no ReDoS
// (verified against a 50k-char adversarial input, 0ms). Every previously
// matched shape (`token=`, `apikey=`, `key=`, etc.) still matches unchanged.
const CRED_QUERY_RE = /[?&](?:[a-z0-9]+[_-])*(api[_-]?key|key|token|access[_-]?token|secret|password|auth)=[^&\s]+/i;
const PRIVATE_HOSTNAME_RE = /^(localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i;
/** KF template expressions are references, not literals — exempt from all rules. */
const TEMPLATE_EXPR_RE = /\{\{[^}]+\}\}/;

// Object keys whose STRING values are developer-authored component-manifest
// prose (langflow field metadata), NOT user-supplied config. A saved graph
// embeds the full component definition per node, so these routinely carry
// example emails/URLs ("e.g. https://api.example.com", "notify ops@acme.com").
// Scanning them would push nearly every legitimate template to PENDING_REVIEW
// and defeat the spec §2 clean→LIVE fast path. We skip RECURSION under these
// keys only — everything the publisher actually controls (field `.value`, node
// label, edge data, and any arbitrary key a crafted-JSON publish injects) is
// still walked. Skipping is fail-SAFE: a missed prose secret is developer-,
// not user-, authored, and the LLM screen still sees the full graph.
const MANIFEST_PROSE_KEYS = new Set([
  'display_name',
  'displayName',
  'info',
  'description',
  'documentation',
  'placeholder',
  'title',
  '_input_type',
]);

function isPrivateTarget(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  // Fix wave 1 (Critical finding): `new URL()` leaves IPv6 literals bracketed
  // on `.hostname` (e.g. `http://[::1]/` -> hostname `'[::1]'`), and
  // `ipaddr.isValid('[::1]')` is false — so without stripping the brackets,
  // every IPv6 loopback/link-local/ULA/IPv4-mapped target silently fell
  // through the gate below as "not blocked". Strip brackets before any check,
  // matching the contract documented on shared-dto's own `isLiteralHostBlocked`
  // / `assertPublicUrl.ts`'s `preflight()` ("callers must lowercase + strip
  // IPv6 brackets first").
  let hostname = url.hostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  if (PRIVATE_HOSTNAME_RE.test(hostname)) return true;
  // Reuse the canonical, already-correct shared-dto helper (same one
  // `assertPublicUrlSync` uses) instead of hand-rolling the
  // normalizeNumericHost + ipaddr.isValid + isBlockedIp composition here —
  // removes the drift risk of two copies of that gate diverging.
  return isLiteralHostBlocked(hostname);
}

function hasUrlCredential(raw: string): boolean {
  if (CRED_QUERY_RE.test(raw)) return true;
  try {
    const url = new URL(raw);
    return url.username !== '' || url.password !== '';
  } catch {
    return false;
  }
}

function checkString(value: string, nodeId: string, field: string, findings: TemplateScanFinding[]): void {
  if (TEMPLATE_EXPR_RE.test(value)) return;
  if (looksLikeSecret(value)) {
    findings.push({ code: 'secret_shaped_value', nodeId, field, detail: 'Secret-shaped string in template config.' });
  }
  if (value.includes('://')) {
    if (hasUrlCredential(value)) {
      findings.push({ code: 'credential_in_url', nodeId, field, detail: 'Credential embedded in URL.' });
    }
    if (isPrivateTarget(value)) {
      findings.push({ code: 'private_target', nodeId, field, detail: `Private/metadata network target: ${value}` });
    }
  }
  if (EMAIL_RE.test(value)) {
    findings.push({ code: 'pii_email', nodeId, field, detail: 'Email address in a default value.' });
  }
}

/**
 * Recursively scan every string leaf reachable from `value`, tracking a dotted
 * `path` for finding attribution. Recursion into a key listed in
 * MANIFEST_PROSE_KEYS is skipped (developer-authored component-manifest prose,
 * not user config — see the constant's note).
 */
function walk(value: unknown, nodeId: string, path: string, findings: TemplateScanFinding[], depth = 0): void {
  if (depth > 32 || value == null) return;
  if (typeof value === 'string') {
    checkString(value, nodeId, path, findings);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walk(value[i], nodeId, `${path}[${i}]`, findings, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      // Skip developer-authored manifest PROSE, but only a STRING leaf under a
      // prose key (a field's `display_name`/`info` text, a component's
      // `description`, etc.). Crucially we gate on the value's TYPE, not just the
      // key name: many connectors declare input fields literally named `title`
      // or `description` (GitLab/Linear/PagerDuty create-issue, …). Such a field
      // is an OBJECT (`{ value, display_name, … }`), not a string, so it is NOT
      // skipped — we still descend and scan its user-supplied `.value`. Only the
      // prose STRING attributes inside get suppressed, which is what keeps the
      // clean→LIVE fast path free of manifest-prose false positives.
      if (MANIFEST_PROSE_KEYS.has(key) && typeof inner === 'string') continue;
      walk(inner, nodeId, path ? `${path}.${key}` : key, findings, depth + 1);
    }
  }
}

/**
 * Deterministic pass of the community-template scan (spec §4.2): secret-shaped
 * strings, credentials in URLs, private-IP/metadata targets, and email PII
 * ANYWHERE in the (already-blanked) graph JSON — every node (field values, the
 * node label, and any other publisher-controlled key) and every edge — except
 * developer-authored component-manifest prose (MANIFEST_PROSE_KEYS). Widened
 * from the original template[field].value-only pass (spec-2 §12 hardening:
 * secrets hidden in a node label, a field's non-`value` sub-key, or an edge
 * were previously invisible to the deterministic pass).
 */
export function runDeterministicScan(nodes: FlowNode[], edges: unknown[] = []): TemplateScanFinding[] {
  const findings: TemplateScanFinding[] = [];
  for (const node of nodes as Array<{ id?: string }>) {
    walk(node, node?.id ?? 'unknown', '', findings);
  }
  for (const edge of edges as Array<{ id?: string }>) {
    walk(edge, edge?.id ? `edge:${edge.id}` : 'edge', '', findings);
  }
  return findings;
}
