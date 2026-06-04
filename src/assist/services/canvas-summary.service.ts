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

// ASMISC-8: cap the canvas summary so a large flow can't blow the Anthropic
// context window (a 400 that surfaced as an unhandled 500). Render at most
// MAX_NODES vertices (with a "… and N more" sentinel) and clamp the whole
// assembled string to MAX_SUMMARY_CHARS (~2000 tokens) as a final backstop.
const MAX_NODES = 50;
const MAX_SUMMARY_CHARS = 8000;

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
    // ASMISC-8: render at most MAX_NODES vertices; a larger graph gets a sentinel.
    const renderedNodes = nodes.slice(0, MAX_NODES);
    for (const n of renderedNodes) {
      const data = n.data ?? {};
      const componentId = typeof data.componentId === 'string' ? xmlEscape(data.componentId) : '(unknown)';
      const fields = Object.entries(data)
        .filter(([k]) => k !== 'componentId')
        .slice(0, 4)
        .map(([k, val]) => `${xmlEscape(k)}=${xmlEscape(this.stringifyValue(val))}`)
        .join(', ');
      lines.push(`  - ${xmlEscape(n.id)} [${componentId}]${fields ? ` (${fields})` : ''}`);
    }
    if (nodes.length > MAX_NODES) {
      lines.push(`  ... and ${nodes.length - MAX_NODES} more nodes`);
    }
    lines.push(`Edges (${edges.length}):`);
    for (const e of edges) {
      lines.push(`  - ${xmlEscape(e.source)}.${xmlEscape(e.sourceHandle ?? '')} -> ${xmlEscape(e.target)}.${xmlEscape(e.targetHandle ?? '')}`);
    }

    // ASMISC-8: final length backstop. Clamp the assembled body so even many
    // edges or wide field rows can't overflow the context window. The closing
    // delimiter is always preserved so the XML wrapper stays well-formed.
    let body = lines.join('\n');
    if (body.length > MAX_SUMMARY_CHARS) {
      body = `${body.slice(0, MAX_SUMMARY_CHARS)}\n... (canvas summary truncated)`;
    }
    return `<canvas_data>\n${body}\n</canvas_data>`;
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
