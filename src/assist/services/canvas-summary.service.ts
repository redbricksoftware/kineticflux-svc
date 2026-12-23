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
// MAX_NODES vertices (with a "… and N more" sentinel) and keep the whole
// assembled string within MAX_SUMMARY_CHARS (~2000 tokens).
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
    const shown = nodes.slice(0, MAX_NODES).map((n) => {
      const { componentId, ...fields } = n.data ?? {};
      const settings = Object.entries(fields)
        .slice(0, 4)
        .map(([k, val]) => `${xmlEscape(k)}=${xmlEscape(this.stringifyValue(val))}`)
        .join(', ');
      return { id: xmlEscape(n.id), type: typeof componentId === 'string' ? xmlEscape(componentId) : '(unknown)', settings: settings && ` (${settings})` };
    });
    const moreNodes = nodes.length > MAX_NODES ? [`  ... and ${nodes.length - MAX_NODES} more nodes`] : [];
    const edgeLine = (e: (typeof edges)[number], nameOf: (id: string) => string) => `  - ${nameOf(e.source)}.${xmlEscape(e.sourceHandle ?? '')} -> ${nameOf(e.target)}.${xmlEscape(e.targetHandle ?? '')}`;

    // Too long: how the flow is wired matters more than the settings, so they get what the vertices and edges leave.
    const shortened = () => {
      const numbers = new Map(shown.map((n, i) => [n.id, `#${i + 1}`]));
      const nameOf = (id: string) => numbers.get(xmlEscape(id)) ?? xmlEscape(id);
      let left = MAX_SUMMARY_CHARS - 300;
      const fitting = (lines: string[]) => lines.slice(0, lines.findIndex((line) => (left -= line.length + 1) < 0) >>> 0);
      const vertexLines = fitting(shown.map((n, i) => `  - #${i + 1} ${n.id} [${n.type}]`));
      const edgeLines = fitting(edges.map((e) => edgeLine(e, nameOf)));
      const settings = fitting(shown.map((n) => n.settings));
      return [
        `Vertices (${nodes.length}); #1, #2 … only name them in the edges below, tools take the id:`,
        ...vertexLines.map((line, i) => line + (settings[i] ?? '')),
        ...moreNodes,
        `Edges (${edges.length}):`,
        ...edgeLines,
        `... not shown: ${edges.length - edgeLines.length} edges, the settings of ${nodes.length - settings.length} vertices (canvas summary truncated)`,
      ].join('\n');
    };
    const full = [`Vertices (${nodes.length}):`, ...shown.map((n) => `  - ${n.id} [${n.type}]${n.settings}`), ...moreNodes, `Edges (${edges.length}):`, ...edges.map((e) => edgeLine(e, xmlEscape))].join('\n');
    return `<canvas_data>\n${full.length <= MAX_SUMMARY_CHARS ? full : shortened()}\n</canvas_data>`;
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
