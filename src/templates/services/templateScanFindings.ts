import ipaddr from 'ipaddr.js';
import type { TemplateScanFinding, TemplateScanVerdict } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import { redactName, redactText } from './templateScanRedaction.js';

/**
 * Bounds on what one scan reports (svc-904-01). Every text in a finding comes from
 * the publisher, and a small template can hold thousands of findings, each with the
 * same long field names in its path. A few of each kind are enough for a reviewer.
 */
export const MAX_FINDINGS_PER_CODE = 20;
export const MAX_FIELD_LENGTH = 200;
export const MAX_NODE_ID_LENGTH = 100;
const MAX_DETAIL_LENGTH = 400;

/** Cuts the middle out of `text`: the start and the end say the most about a path or a URL. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const tailLength = Math.floor(max / 3);
  // Never half a surrogate pair: Postgres refuses to store one in a jsonb column.
  const head = text.slice(0, max - tailLength - 1).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(-tailLength).replace(/^[\uDC00-\uDFFF]/, '');
  return `${head}…${tail}`;
}

/** Metadata services outside the link-local range (Google by name, AWS over IPv6, Alibaba). */
const METADATA_HOSTS = new Set(['metadata.google.internal', 'fd00:ec2::254', '100.100.100.200']);

/** How serious a finding is among those of its kind (svc-910-03): 0 is most likely harmless, 2 is serious. */
function seriousness({ code, nodeId, field, detail }: TemplateScanFinding): 0 | 1 | 2 {
  // The canvas builds the id of an edge from two UUIDs, which look like a secret.
  if (code === 'secret_shaped_value') return field === 'id' && nodeId?.startsWith('edge:') ? 0 : 1;
  if (code !== 'private_target') return 1;
  // A public name for a private address hides what it is.
  if (detail.includes('(resolved via DNS)')) return 2;
  const [, ipv6, name] = /:\/\/(?:\[([^\]]*)\]|([^/:]*))/.exec(detail) ?? [];
  const host = ipv6 === undefined ? (name ?? '') : ipaddr.isValid(ipv6) ? ipaddr.process(ipv6).toString() : ipv6;
  if (METADATA_HOSTS.has(host) || host.startsWith('169.254.') || /^fe[89ab]/.test(ipv6 ?? '')) return 2;
  return host === 'localhost' || host.startsWith('127.') || host === '0.0.0.0' || host === '::1' || host === '::' ? 0 : 1;
}

/** Findings with the same place are repetitions. The entries of a list are one place, but each URL counts. */
function placeOf({ code, nodeId, field, detail }: TemplateScanFinding): string {
  return detail.includes('://') ? detail : `${code} ${nodeId} ${field?.replace(/\[\d+\]/g, '')} ${detail}`;
}

interface RankedFinding {
  finding: TemplateScanFinding;
  place: string;
  rank: number;
}

/**
 * Collects findings within the bounds above. The limit is per code, so that many
 * harmless findings cannot push a serious one out of the list. Within a code, a
 * finding for a new place comes before a repetition, and a serious one before a
 * harmless one. What is left out is itself reported as a finding, so a cut result
 * never counts as a clean one.
 */
export class TemplateScanFindings {
  /** Per code: the count of all findings, and the best ones, best first. */
  private readonly byCode = new Map<string, { count: number; best: RankedFinding[] }>();

  push(finding: TemplateScanFinding): void {
    const kind = this.byCode.get(finding.code) ?? { count: 0, best: [] };
    this.byCode.set(finding.code, kind);
    kind.count++;

    const { best } = kind;
    const place = placeOf(finding);
    const rank = (best.some((other) => other.place === place) ? 0 : 10) + seriousness(finding);
    if (best.length === MAX_FINDINGS_PER_CODE && rank <= best[best.length - 1].rank) return;
    const at = best.findIndex((other) => other.rank < rank);
    best.splice(at < 0 ? best.length : at, 0, {
      place,
      rank,
      finding: {
        ...finding,
        ...(finding.nodeId !== undefined && { nodeId: shorten(finding.nodeId, MAX_NODE_ID_LENGTH) }),
        ...(finding.field !== undefined && { field: shorten(finding.field, MAX_FIELD_LENGTH) }),
        detail: shorten(finding.detail, MAX_DETAIL_LENGTH),
      },
    });
    if (best.length > MAX_FINDINGS_PER_CODE) best.pop();
  }

  toArray(): TemplateScanFinding[] {
    const kinds = [...this.byCode];
    const listed = kinds.flatMap(([, { best }]) => best.map(({ finding }) => finding));
    const leftOut = kinds.filter(([, { count }]) => count > MAX_FINDINGS_PER_CODE).map(([code, { count }]) => `${count - MAX_FINDINGS_PER_CODE} more ${code}`);
    if (leftOut.length === 0) return listed;
    return [...listed, { code: 'findings_truncated', detail: `Not every finding is listed: ${leftOut.join(', ')}.` }];
  }
}

/** For findings from elsewhere: those of the LLM, which can quote the template, and stored ones. */
export function boundFindings(findings: readonly TemplateScanFinding[]): TemplateScanFinding[] {
  const bounded = new TemplateScanFindings();
  for (const finding of findings) {
    bounded.push({
      code: String(finding.code),
      ...(finding.nodeId != null && { nodeId: redactName(String(finding.nodeId)) }),
      ...(finding.field != null && { field: redactName(String(finding.field)) }),
      detail: redactText(String(finding.detail ?? '')),
    });
  }
  return bounded.toArray();
}

/**
 * For a stored verdict, which may be older than the bounds. The column is plain JSON:
 * one malformed verdict must not break the whole review queue (svc-910-04).
 */
export function boundVerdict(verdict: TemplateScanVerdict | null): TemplateScanVerdict | null {
  if (!verdict) return null;
  const stored: unknown = verdict.findings;
  const findings = Array.isArray(stored) ? stored.filter((f): f is TemplateScanFinding => typeof f === 'object' && f !== null) : [];
  return { ...verdict, findings: boundFindings(findings) };
}
