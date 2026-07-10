import ipaddr from 'ipaddr.js';
import { isBlockedIp, normalizeNumericHost } from '@kineticflux/shared-dto/network';
import type { TemplateScanFinding } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import { looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';

export const SCANNER_VERSION = 1;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const CRED_QUERY_RE = /[?&](api[_-]?key|key|token|access[_-]?token|secret|password|auth)=[^&\s]+/i;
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
  const hostname = url.hostname.toLowerCase();
  if (PRIVATE_HOSTNAME_RE.test(hostname)) return true;
  // normalizeNumericHost returns the hostname UNCHANGED (not null) when it is a
  // real DNS name, not a numeric IPv4 form — so we must gate isBlockedIp on
  // "is this actually a parseable IP literal" ourselves, exactly like the
  // codebase's real SSRF guard does (assertPublicUrlSync: `ipaddr.isValid(hostname)
  // && isBlockedIp(hostname)`). Skipping this gate would call isBlockedIp on
  // ordinary hostnames like 'api.example.com'; isBlockedIp fails CLOSED on
  // unparseable input (returns true), which would flag every public URL as a
  // private target — a false-positive generator, not a stronger check.
  const numeric = normalizeNumericHost(hostname);
  return ipaddr.isValid(numeric) && isBlockedIp(numeric);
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
