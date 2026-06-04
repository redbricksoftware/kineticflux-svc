// svc/src/assist/services/canvas-summary.service.ts
import { Injectable } from '@nestjs/common';

interface FlowGraphLike {
  nodes?: Array<{ id: string; data?: Record<string, unknown> }>;
  edges?: Array<{ source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null }>;
}

/**
 * Minimal XML entity encoding for user-supplied strings embedded inside XML
 * delimiters. Prevents a crafted field value containing `</canvas_data>` (or
 * similar) from breaking out of the delimiter wrapper and injecting arbitrary
 * instruction text into the system prompt.
 *
 * Only encodes the three characters that can structurally affect an XML tag:
 * `&`, `<`, `>`. Single/double quotes are NOT escaped here because the values
 * are embedded as text content (not attribute values).
 */
export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

@Injectable()
export class CanvasSummaryService {
  /**
   * Returns a system-prompt-ready string describing the current canvas state.
   *
   * Prompt-injection mitigation (AS1 MEDIUM): the entire block is wrapped in
   * `<canvas_data>…</canvas_data>` XML delimiters so that Anthropic's prompt
   * hardening guidance applies and the model can distinguish user-authored
   * field values from surrounding instruction text. User-authored content is
   * XML-escaped before interpolation to prevent delimiter escape attacks.
   */
  summarize(flowData: unknown): string {
    const f = (flowData ?? {}) as FlowGraphLike;
    const nodes = f.nodes ?? [];
    const edges = f.edges ?? [];
    if (nodes.length === 0 && edges.length === 0) return '<canvas_data>Flow is empty.</canvas_data>';
    const lines: string[] = [];
    lines.push(`Vertices (${nodes.length}):`);
    for (const n of nodes) {
      const data = n.data ?? {};
      const componentId = typeof data.componentId === 'string' ? xmlEscape(data.componentId) : '(unknown)';
      const fields = Object.entries(data)
        .filter(([k]) => k !== 'componentId')
        .slice(0, 4)
        .map(([k, val]) => `${xmlEscape(k)}=${xmlEscape(this.stringifyValue(val))}`)
        .join(', ');
      lines.push(`  - ${xmlEscape(n.id)} [${componentId}]${fields ? ` (${fields})` : ''}`);
    }
    lines.push(`Edges (${edges.length}):`);
    for (const e of edges) {
      lines.push(`  - ${xmlEscape(e.source)}.${xmlEscape(e.sourceHandle ?? '')} -> ${xmlEscape(e.target)}.${xmlEscape(e.targetHandle ?? '')}`);
    }
    return `<canvas_data>\n${lines.join('\n')}\n</canvas_data>`;
  }

  private stringifyValue(v: unknown): string {
    if (v && typeof v === 'object' && 'variableName' in (v as Record<string, unknown>)) {
      return `<var:${(v as { variableName: string }).variableName}>`;
    }
    if (typeof v === 'string' && v.length > 60) return `${v.slice(0, 57)}...`;
    // Use JSON.stringify for non-string objects rather than String(v) to avoid
    // [object Object] noise and prototype-polluted toString output (LOW: review §AS1).
    // Cap the serialized object at 60 chars to prevent unbounded prompt growth.
    if (v !== null && typeof v === 'object') {
      const s = JSON.stringify(v);
      return s.length > 60 ? `${s.slice(0, 57)}...` : s;
    }
    return String(v);
  }
}
