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

function walk(value: unknown, nodeId: string, field: string, findings: TemplateScanFinding[], depth = 0): void {
  if (depth > 32 || value == null) return;
  if (typeof value === 'string') {
    checkString(value, nodeId, field, findings);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, nodeId, field, findings, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) walk(inner, nodeId, field, findings, depth + 1);
  }
}

/**
 * Deterministic pass of the community-template scan (spec §4.2): secret-shaped
 * strings, credentials in URLs, private-IP/metadata targets, and email PII in
 * default values, anywhere in the (already-blanked) graph JSON.
 */
export function runDeterministicScan(nodes: FlowNode[]): TemplateScanFinding[] {
  const findings: TemplateScanFinding[] = [];
  for (const node of nodes as Array<{ id?: string; data?: { node?: { template?: Record<string, unknown> } } }>) {
    const template = node?.data?.node?.template;
    if (!template || typeof template !== 'object') continue;
    const nodeId = node.id ?? 'unknown';
    for (const [field, cfg] of Object.entries(template)) {
      const value = (cfg as { value?: unknown } | null)?.value;
      walk(value, nodeId, field, findings);
    }
  }
  return findings;
}
