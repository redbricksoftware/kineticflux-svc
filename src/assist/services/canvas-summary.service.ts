// svc/src/assist/services/canvas-summary.service.ts
import { Injectable } from '@nestjs/common';

interface FlowGraphLike {
  nodes?: Array<{ id: string; data?: Record<string, unknown> }>;
  edges?: Array<{ source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null }>;
}

@Injectable()
export class CanvasSummaryService {
  summarize(flowData: unknown): string {
    const f = (flowData ?? {}) as FlowGraphLike;
    const nodes = f.nodes ?? [];
    const edges = f.edges ?? [];
    if (nodes.length === 0 && edges.length === 0) return 'Flow is empty.';
    const lines: string[] = [];
    lines.push(`Vertices (${nodes.length}):`);
    for (const n of nodes) {
      const data = n.data ?? {};
      const componentId = typeof data.componentId === 'string' ? data.componentId : '(unknown)';
      const fields = Object.entries(data)
        .filter(([k]) => k !== 'componentId')
        .slice(0, 4)
        .map(([k, val]) => `${k}=${this.stringifyValue(val)}`)
        .join(', ');
      lines.push(`  - ${n.id} [${componentId}]${fields ? ` (${fields})` : ''}`);
    }
    lines.push(`Edges (${edges.length}):`);
    for (const e of edges) {
      lines.push(`  - ${e.source}.${e.sourceHandle ?? ''} -> ${e.target}.${e.targetHandle ?? ''}`);
    }
    return lines.join('\n');
  }

  private stringifyValue(v: unknown): string {
    if (v && typeof v === 'object' && 'variableName' in (v as Record<string, unknown>)) {
      return `<var:${(v as { variableName: string }).variableName}>`;
    }
    if (typeof v === 'string' && v.length > 60) return `${v.slice(0, 57)}...`;
    if (v !== null && typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
}
