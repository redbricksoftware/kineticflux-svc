// svc/src/assist/services/canvas-summary.service.ts
import { Injectable } from '@nestjs/common';

interface FlowDataLike {
  vertices: Array<{ id: string; componentId: string; data?: { config?: Record<string, unknown> } }>;
  edges: Array<{ source: string; sourceHandle: string; target: string; targetHandle: string }>;
}

@Injectable()
export class CanvasSummaryService {
  summarize(flowData: unknown): string {
    const f = flowData as FlowDataLike;
    if (!f.vertices?.length && !f.edges?.length) return 'Flow is empty.';
    const lines: string[] = [];
    lines.push(`Vertices (${f.vertices?.length ?? 0}):`);
    for (const v of f.vertices ?? []) {
      const cfg = v.data?.config ?? {};
      const fields = Object.entries(cfg)
        .slice(0, 4)
        .map(([k, val]) => `${k}=${this.stringifyValue(val)}`)
        .join(', ');
      lines.push(`  - ${v.id} [${v.componentId}]${fields ? ` (${fields})` : ''}`);
    }
    lines.push(`Edges (${f.edges?.length ?? 0}):`);
    for (const e of f.edges ?? []) {
      lines.push(`  - ${e.source}.${e.sourceHandle} -> ${e.target}.${e.targetHandle}`);
    }
    return lines.join('\n');
  }

  private stringifyValue(v: unknown): string {
    if (v && typeof v === 'object' && 'variableName' in (v as Record<string, unknown>)) {
      return `<var:${(v as { variableName: string }).variableName}>`;
    }
    if (typeof v === 'string' && v.length > 60) return `${v.slice(0, 57)}...`;
    return String(v);
  }
}
