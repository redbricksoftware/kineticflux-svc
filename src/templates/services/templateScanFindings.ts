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

/**
 * Collects findings within the bounds above. The limit is per code, so that many
 * harmless findings cannot push a serious one out of the list. What is left out is
 * itself reported as a finding, so a cut result never counts as a clean one.
 */
export class TemplateScanFindings {
  private readonly listed: TemplateScanFinding[] = [];
  private readonly counts = new Map<string, number>();

  push(finding: TemplateScanFinding): void {
    const count = (this.counts.get(finding.code) ?? 0) + 1;
    this.counts.set(finding.code, count);
    if (count > MAX_FINDINGS_PER_CODE) return;
    this.listed.push({
      ...finding,
      ...(finding.nodeId !== undefined && { nodeId: shorten(String(finding.nodeId), MAX_NODE_ID_LENGTH) }),
      ...(finding.field !== undefined && { field: shorten(finding.field, MAX_FIELD_LENGTH) }),
      detail: shorten(finding.detail, MAX_DETAIL_LENGTH),
    });
  }

  toArray(): TemplateScanFinding[] {
    const leftOut = [...this.counts].filter(([, count]) => count > MAX_FINDINGS_PER_CODE).map(([code, count]) => `${count - MAX_FINDINGS_PER_CODE} more ${code}`);
    if (leftOut.length === 0) return this.listed;
    return [...this.listed, { code: 'findings_truncated', detail: `Not every finding is listed: ${leftOut.join(', ')}.` }];
  }
}

/** For findings from elsewhere: those of the LLM, which can quote the template, and stored ones. */
export function boundFindings(findings: readonly TemplateScanFinding[]): TemplateScanFinding[] {
  const bounded = new TemplateScanFindings();
  for (const finding of findings) {
    bounded.push({
      ...finding,
      ...(finding.nodeId !== undefined && { nodeId: redactName(String(finding.nodeId)) }),
      ...(finding.field !== undefined && { field: redactName(finding.field) }),
      detail: redactText(finding.detail),
    });
  }
  return bounded.toArray();
}

/** For a stored verdict, which may be older than the bounds. */
export function boundVerdict(verdict: TemplateScanVerdict | null): TemplateScanVerdict | null {
  return verdict && { ...verdict, findings: boundFindings(verdict.findings) };
}
