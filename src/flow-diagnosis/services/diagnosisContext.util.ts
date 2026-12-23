import { VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import type { VertexErrorPayload, VertexIOSummary } from '@kineticflux/shared-dto/runs/flowRunVertexResult.entity';
import { isSensitiveKey, redactSecretsDeep } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { hideInError } from '../../shared/hideInError.js';

/**
 * AUTODIAG task 4 — diagnosis LLM context assembly.
 *
 * The context is the ONLY thing the diagnosis prompt ships to the model, so its
 * secret hygiene is load-bearing (D7 fail-closed):
 *   1. {@link stripSecretKeysDeep} REMOVES any config key whose name reads as a
 *      credential (`apiKey`, `token`, `secret`, `password`, `credential`, …) from
 *      the failing-vertex config lifted off the flow graph — the key is absent,
 *      not sentinel-masked.
 *   2. {@link hideInError} hides a credential INSIDE a text: a key in a sentence, headers
 *      as JSON, the password or a parameter of an address. The rules are those by which the
 *      API shows errors to readers (svc-051-02).
 *   3. {@link redactSecretsDeep} then walks the WHOLE assembled object and replaces
 *      any value-shaped secret sitting under an innocuous key (e.g. a raw `sk-ant-…`
 *      stored in a `url` field) with `[REDACTED]`.
 *
 * Only per-vertex SUMMARIES (`inputSummary` / `outputSummary` — `{keys,size}`) are
 * included; the full `select:false` payload columns are never read (the job never
 * calls `FlowRunVertexResultService.findPayload`).
 */

export interface DiagnosisRunSummary {
  flowRunId: string;
  flowId: string;
  status: string;
  error: unknown;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface DiagnosisFailingVertex {
  vertexId: string;
  componentId: string;
  status: string;
  error: VertexErrorPayload | null;
  /** The failing vertex's graph-node config, secret-named keys removed. */
  config: Record<string, unknown>;
  inputSummary: VertexIOSummary | null;
  outputSummary: VertexIOSummary | null;
}

export interface DiagnosisGraphSummary {
  nodes: Array<{ id: string; label: string; componentId: string | null }>;
  edges: Array<{ source: string; target: string }>;
}

export interface DiagnosisComponentNote {
  aiSummary: string | null;
  aiSystemPromptNotes: string | null;
}

export interface DiagnosisContext {
  runSummary: DiagnosisRunSummary;
  failingVertices: DiagnosisFailingVertex[];
  graphSummary: DiagnosisGraphSummary;
  /** Keyed by componentId — Assist AI metadata for each failing component. */
  componentNotes: Record<string, DiagnosisComponentNote>;
}

export interface DiagnosisContextInput {
  run: {
    flowRunId: string;
    flowId: string;
    status: string;
    error: unknown;
    startedAt: Date | string | null;
    finishedAt: Date | string | null;
    flowSnapshot: FlowGraph | null;
  };
  /** All vertex-result rows for the run (from `findByRunId`); filtered here. */
  vertexResults: FlowRunVertexResultDTO[];
  componentNotes: Record<string, DiagnosisComponentNote>;
}

const MAX_STRIP_DEPTH = 32;

/**
 * Deep copy of `value` with every property whose KEY reads as a credential
 * ({@link isSensitiveKey}) omitted entirely. Unlike `redactSecretsDeep` (which
 * substitutes a sentinel), this makes the key absent — the diagnosis config must
 * not even hint that a credential field existed. Arrays are mapped; primitives
 * pass through. Depth-capped as a stack-overflow guard on adversarial nesting.
 */
export function stripSecretKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > MAX_STRIP_DEPTH) return undefined;
  if (Array.isArray(value)) return value.map((v) => stripSecretKeysDeep(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) continue; // drop the credential-named key
      out[k] = stripSecretKeysDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

function labelOf(data: Record<string, unknown>): string {
  for (const field of ['label', 'name', 'displayName', 'componentId'] as const) {
    if (typeof data[field] === 'string' && data[field].length > 0) return data[field];
  }
  return '(unnamed)';
}

function toIso(v: Date | string | null): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Pure assembler: fixture-in, context-out. Callers (the job) do the org-scoped
 * DB reads and pass the run (with `flowSnapshot`), the vertex-result rows, and
 * the resolved component notes; this stitches + sanitizes them.
 */
export function buildDiagnosisContext(input: DiagnosisContextInput): DiagnosisContext {
  const graph: FlowGraph = input.run.flowSnapshot ?? { nodes: [], edges: [] };
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  const failingVertices: DiagnosisFailingVertex[] = input.vertexResults
    .filter((v) => v.status === VertexResultStatusENUM.FAILED || v.status === VertexResultStatusENUM.TIMED_OUT)
    .map((v) => {
      const rawConfig = (nodeById.get(v.vertexId)?.data ?? {}) as Record<string, unknown>;
      return {
        vertexId: v.vertexId,
        componentId: v.componentId,
        status: v.status,
        error: v.error ?? null,
        // Hidden first: in a row such as { key: 'X-Api-Key', value } the key says what the value is, and goes too.
        config: stripSecretKeysDeep(hideInError(rawConfig)) as Record<string, unknown>,
        inputSummary: v.inputSummary ?? null,
        outputSummary: v.outputSummary ?? null,
      };
    });

  const graphSummary: DiagnosisGraphSummary = {
    nodes: graph.nodes.map((n) => {
      const data = (n.data ?? {}) as Record<string, unknown>;
      return { id: n.id, label: labelOf(data), componentId: typeof data.componentId === 'string' ? data.componentId : null };
    }),
    edges: graph.edges.map((e) => ({ source: e.source, target: e.target })),
  };

  const context: Omit<DiagnosisContext, 'componentNotes'> = {
    runSummary: {
      flowRunId: input.run.flowRunId,
      flowId: input.run.flowId,
      status: input.run.status,
      error: input.run.error ?? null,
      startedAt: toIso(input.run.startedAt),
      finishedAt: toIso(input.run.finishedAt),
    },
    failingVertices,
    graphSummary,
  };

  // The notes are our own text about a component, with examples of headers in it.
  // Defense-in-depth: sentinel any value-shaped secret under an innocuous key.
  return redactSecretsDeep({ ...(hideInError(context) as typeof context), componentNotes: input.componentNotes }) as DiagnosisContext;
}
