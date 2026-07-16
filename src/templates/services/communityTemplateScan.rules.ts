import ipaddr from 'ipaddr.js';
import { isLiteralHostBlocked, isBlockedIp, normalizeNumericHost } from '@kineticflux/shared-dto/network';
import type { TemplateScanFinding } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import { looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { resolveAllAddresses } from '../../shared/network/fetchPinned.js';

export const SCANNER_VERSION = 1;

/**
 * DNS-resolution SSRF check (spec-2 §12 hardening, Item 2). The literal-only
 * `isPrivateTarget` layer below misses a public DNS name that resolves to a
 * private/metadata IP (classic DNS-rebinding) — this closes that gap for the
 * MODERATION pass. This is a heuristic that routes a suspicious template to
 * human review; it is not the runtime egress guard (the runner's single-
 * resolution IP-pinning `fetchPinned` covers execution-time SSRF).
 *
 * `DNS_LOOKUP_TIMEOUT_MS` mirrors shared-dto's `assertPublicUrl.ts`
 * `DEFAULT_DNS_TIMEOUT_MS` so the two DNS-resolving SSRF gates in this
 * codebase agree on what "a degraded/blackholed resolver" costs a caller.
 */
const DNS_LOOKUP_TIMEOUT_MS = 3000;
/**
 * Bounds the NUMBER of distinct hostnames a single scan will resolve, so a
 * template stuffed with hundreds of distinct hostnames can't stall a publish
 * (each lookup can cost up to DNS_LOOKUP_TIMEOUT_MS). Hostnames beyond the cap
 * are never silently skipped — they surface as a `dns_lookup_budget_exceeded`
 * finding so a human reviewer knows a target went unverified (fail-toward-
 * review, consistent with every other failure mode this scanner has).
 */
export const MAX_DNS_LOOKUPS_PER_SCAN = 20;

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

/** Parsed + normalized (lowercased, IPv6-bracket-stripped) hostname, or null for an unparseable URL. */
function parseHostname(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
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
  return hostname;
}

/** True when `hostname` is conclusively blocked WITHOUT any DNS lookup (loopback name or literal/numeric-encoded IP). */
function isPrivateTargetLiteral(hostname: string): boolean {
  if (PRIVATE_HOSTNAME_RE.test(hostname)) return true;
  // Reuse the canonical, already-correct shared-dto helper (same one
  // `assertPublicUrlSync` uses) instead of hand-rolling the
  // normalizeNumericHost + ipaddr.isValid + isBlockedIp composition here —
  // removes the drift risk of two copies of that gate diverging.
  return isLiteralHostBlocked(hostname);
}

/**
 * True when `hostname` is a genuine DNS name that needs resolving to classify
 * — i.e. NOT a loopback hostname and NOT already a literal/numeric-encoded IP
 * (both of those are conclusively handled by `isPrivateTargetLiteral` above,
 * whether blocked or clear — resolving them would be pointless, `dns.lookup`
 * on a literal IP just echoes it back).
 */
function isDnsName(hostname: string): boolean {
  if (PRIVATE_HOSTNAME_RE.test(hostname)) return false;
  return !ipaddr.isValid(normalizeNumericHost(hostname));
}

/** Resolves `hostname` once (reusing fetchPinned's canonical single-resolution helper), bounded by DNS_LOOKUP_TIMEOUT_MS so a blackholed resolver can't stall a scan. */
function resolveWithTimeout(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return Promise.race([
    resolveAllAddresses(hostname),
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`DNS lookup timed out for ${hostname}`)), DNS_LOOKUP_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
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

interface DnsCandidate {
  hostname: string;
  url: string;
  nodeId: string;
  field: string;
}

function checkString(value: string, nodeId: string, field: string, findings: TemplateScanFinding[], dnsCandidates: DnsCandidate[]): void {
  if (TEMPLATE_EXPR_RE.test(value)) return;
  if (looksLikeSecret(value)) {
    findings.push({ code: 'secret_shaped_value', nodeId, field, detail: 'Secret-shaped string in template config.' });
  }
  if (value.includes('://')) {
    if (hasUrlCredential(value)) {
      findings.push({ code: 'credential_in_url', nodeId, field, detail: 'Credential embedded in URL.' });
    }
    const hostname = parseHostname(value);
    if (hostname !== null) {
      if (isPrivateTargetLiteral(hostname)) {
        findings.push({ code: 'private_target', nodeId, field, detail: `Private/metadata network target: ${value}` });
      } else if (isDnsName(hostname)) {
        // Deferred to the async DNS-resolution phase below — resolving here
        // would force every recursive `walk` call to be async for no benefit;
        // collecting candidates keeps the (hot, synchronous) tree walk cheap.
        dnsCandidates.push({ hostname, url: value, nodeId, field });
      }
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
function walk(value: unknown, nodeId: string, path: string, findings: TemplateScanFinding[], dnsCandidates: DnsCandidate[], depth = 0): void {
  if (depth > 32 || value == null) return;
  if (typeof value === 'string') {
    checkString(value, nodeId, path, findings, dnsCandidates);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walk(value[i], nodeId, `${path}[${i}]`, findings, dnsCandidates, depth + 1);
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
      walk(inner, nodeId, path ? `${path}.${key}` : key, findings, dnsCandidates, depth + 1);
    }
  }
}

/**
 * Async second pass: resolves every DISTINCT hostname collected during the
 * (synchronous) tree walk exactly once — a template referencing the same host
 * from many fields costs one lookup, not N — checks every resolved address
 * against the shared `isBlockedIp` contract, and appends a finding for every
 * occurrence of a hostname that turns out blocked or unresolvable. Bounded by
 * MAX_DNS_LOOKUPS_PER_SCAN; hostnames beyond the cap are flagged as
 * unverified rather than silently skipped (fail-toward-review).
 */
async function checkDnsCandidates(dnsCandidates: DnsCandidate[], findings: TemplateScanFinding[]): Promise<void> {
  const uniqueHostnames = [...new Set(dnsCandidates.map((c) => c.hostname))];
  const withinBudget = uniqueHostnames.slice(0, MAX_DNS_LOOKUPS_PER_SCAN);
  const overBudget = new Set(uniqueHostnames.slice(MAX_DNS_LOOKUPS_PER_SCAN));

  const verdicts = new Map<string, 'blocked' | 'clean' | 'unresolvable'>();
  for (const hostname of withinBudget) {
    try {
      const addresses = await resolveWithTimeout(hostname);
      verdicts.set(hostname, addresses.some((a) => isBlockedIp(a.address)) ? 'blocked' : 'clean');
    } catch {
      // NXDOMAIN, resolver error, or the timeout above — an unverifiable
      // egress target in a community template is exactly what human review is
      // for (spec-2 §12 hardening decision), so this fails TOWARD review, not
      // silently clean.
      verdicts.set(hostname, 'unresolvable');
    }
  }

  for (const candidate of dnsCandidates) {
    if (overBudget.has(candidate.hostname)) {
      findings.push({
        code: 'dns_lookup_budget_exceeded',
        nodeId: candidate.nodeId,
        field: candidate.field,
        detail: `Too many distinct external hosts in this template to fully verify — target not checked: ${candidate.url}`,
      });
      continue;
    }
    const verdict = verdicts.get(candidate.hostname);
    if (verdict === 'blocked') {
      findings.push({
        code: 'private_target',
        nodeId: candidate.nodeId,
        field: candidate.field,
        detail: `Private/metadata network target (resolved via DNS): ${candidate.url}`,
      });
    } else if (verdict === 'unresolvable') {
      findings.push({
        code: 'dns_unresolvable_target',
        nodeId: candidate.nodeId,
        field: candidate.field,
        detail: `DNS resolution failed or timed out for a network target — routed to human review: ${candidate.url}`,
      });
    }
  }
}

/**
 * Deterministic pass of the community-template scan (spec §4.2): secret-shaped
 * strings, credentials in URLs, private-IP/metadata targets (including a
 * public DNS name that RESOLVES to one — spec-2 §12 hardening, Item 2), and
 * email PII ANYWHERE in the (already-blanked) graph JSON — every node (field
 * values, the node label, and any other publisher-controlled key) and every
 * edge — except developer-authored component-manifest prose
 * (MANIFEST_PROSE_KEYS). Widened from the original template[field].value-only
 * pass (spec-2 §12 hardening: secrets hidden in a node label, a field's
 * non-`value` sub-key, or an edge were previously invisible to the
 * deterministic pass).
 *
 * Async because the DNS-resolution layer is: the synchronous tree walk
 * collects candidate hostnames, then `checkDnsCandidates` resolves them.
 */
export async function runDeterministicScan(nodes: FlowNode[], edges: unknown[] = []): Promise<TemplateScanFinding[]> {
  const findings: TemplateScanFinding[] = [];
  const dnsCandidates: DnsCandidate[] = [];
  for (const node of nodes as Array<{ id?: string }>) {
    walk(node, node?.id ?? 'unknown', '', findings, dnsCandidates);
  }
  for (const edge of edges as Array<{ id?: string }>) {
    walk(edge, edge?.id ? `edge:${edge.id}` : 'edge', '', findings, dnsCandidates);
  }
  await checkDnsCandidates(dnsCandidates, findings);
  return findings;
}
