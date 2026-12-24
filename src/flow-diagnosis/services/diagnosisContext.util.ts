import { VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import type { VertexErrorPayload, VertexIOSummary } from '@kineticflux/shared-dto/runs/flowRunVertexResult.entity';
import { isSensitiveKey, redactSecretsDeep } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { hideInError } from '../../shared/hideInError.js';
import { isNoCredential } from './credentialWords.js';
import { hiderForModel, withoutNote } from './strictHide.js';

/**
 * AUTODIAG task 4 — diagnosis LLM context assembly.
 *
 * The context is the ONLY thing the diagnosis prompt ships to the model, so its
 * secret hygiene is load-bearing (D7 fail-closed):
 *   1. {@link stripSecretKeysDeep} REMOVES any config key whose name reads as a
 *      credential (`apiKey`, `token`, `secret`, `password`, `credential`, …) from
 *      the failing-vertex config lifted off the flow graph — the key is absent,
 *      not sentinel-masked.
 *   2. {@link hiderForModel} cuts long texts and hides what a model provider must not get, although
 *      a reader of the API may see it.
 *      {@link hideInError} hides a credential INSIDE a text: a key in a sentence, headers
 *      as JSON, the password or a parameter of an address. The rules are those by which the
 *      API shows errors to readers (svc-051-02).
 *   3. {@link redactSecretsDeep} then walks the WHOLE assembled object and replaces
 *      any value-shaped secret sitting under an innocuous key (e.g. a raw `sk-ant-…`
 *      stored in a `url` field) with `[REDACTED]`.
 *
 * What is left is cut to {@link DIAGNOSIS_CONTEXT_MAX_CHARS} in the end, after the hiding:
 * half a credential would not be recognised.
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

/** The failures of one step with the same error code: one, or as many as iterations of a loop. */
export interface DiagnosisFailure {
  status: string;
  code: string | null;
  count: number;
  /** The first {@link MAX_SAMPLES} of them. */
  samples: Array<{
    /** Of the loop, outer to inner ('2.0.7'), or null outside of one. */
    loopIteration: string | null;
    error: VertexErrorPayload | null;
    inputSummary: VertexIOSummary | null;
    outputSummary: VertexIOSummary | null;
  }>;
}

export interface DiagnosisFailingVertex {
  vertexId: string;
  componentId: string;
  /** The failing vertex's graph-node config, secret-named keys removed. */
  config: Record<string, unknown>;
  failures: DiagnosisFailure[];
}

export interface DiagnosisGraphSummary {
  nodes: Array<{ id: string; label: string; componentId: string | null }>;
  edges: Array<{ source: string; target: string }>;
  /** How many steps did not fit. */
  nodesLeftOut?: number;
}

export interface DiagnosisComponentNote {
  aiSummary: string | null;
  aiSystemPromptNotes: string | null;
}

export interface DiagnosisContext {
  runSummary: DiagnosisRunSummary;
  /** The one that the error of the run names first, then as they failed. */
  failingVertices: DiagnosisFailingVertex[];
  /** How many failing steps did not fit. */
  failingVerticesLeftOut?: number;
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
  /** Vertex-result rows of the run (from `findFailed`); others than failures are left out here. */
  vertexResults: FlowRunVertexResultDTO[];
  componentNotes: Record<string, DiagnosisComponentNote>;
}

const MAX_STRIP_DEPTH = 32;

/**
 * Characters of JSON that each part of the context may have. Together they stay within the
 * 30,000 tokens for which the credits of a diagnosis are held (DiagnosisEligibilityService):
 * about 2.7 characters a token, because ids take more tokens than words. (svc-051-06)
 */
const MAX_CHARS = { runError: 8_000, steps: 40_000, graph: 16_000, notes: 15_000 } as const;
export const DIAGNOSIS_CONTEXT_MAX_CHARS = 80_000;
/** Of one step, so that the first always fits. */
const MAX_STEP_CHARS = { config: 12_000, sample: 2_500 } as const;
/** Of each part, before the hiding: more than can be sent, so that what is sent is chosen from it. */
const MAX_READ = { runError: 30_000, config: 40_000, stepError: 10_000, label: 200 } as const;
const MAX_SAMPLES = 2;
const MAX_FAILURE_KINDS = 5;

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

  const runErrorText = JSON.stringify(input.run.error ?? null);
  const { hide, isSpent } = hiderForModel();
  const runError = hide(input.run.error ?? null, MAX_READ.runError);
  const namedInRunError = (vertexId: string): number => (runErrorText.includes(vertexId) ? 0 : 1);
  const steps = failingSteps(input.vertexResults).sort((a, b) => namedInRunError(a.vertexId) - namedInRunError(b.vertexId));
  // As many as can be looked at. More of them would not fit anyway.
  const failingVertices: DiagnosisFailingVertex[] = [];
  for (const step of steps) {
    if (isSpent()) break;
    failingVertices.push({
      ...step,
      // Hidden first: in a row such as { key: 'X-Api-Key', value } the key says what the value is, and goes too.
      config: stripSecretKeysDeep(hideInError(hide(nodeById.get(step.vertexId)?.data ?? {}, MAX_READ.config), isNoCredential)) as Record<string, unknown>,
      failures: step.failures.map((failure) => ({ ...failure, samples: failure.samples.map((sample) => ({ ...sample, error: hide(sample.error, MAX_READ.stepError) })) })),
    });
  }

  const { hide: hideLabel } = hiderForModel();
  const graphSummary: DiagnosisGraphSummary = {
    nodes: graph.nodes.map((n) => {
      const data = (n.data ?? {}) as Record<string, unknown>;
      return { id: n.id, label: hideLabel(labelOf(data), MAX_READ.label), componentId: typeof data.componentId === 'string' ? data.componentId : null };
    }),
    edges: graph.edges.map((e) => ({ source: e.source, target: e.target })),
  };

  const context: Omit<DiagnosisContext, 'componentNotes'> = {
    runSummary: {
      flowRunId: input.run.flowRunId,
      flowId: input.run.flowId,
      status: input.run.status,
      error: runError,
      startedAt: toIso(input.run.startedAt),
      finishedAt: toIso(input.run.finishedAt),
    },
    failingVertices,
    graphSummary,
  };

  // The notes are our own text about a component, with examples of headers in it.
  // Defense-in-depth: sentinel any value-shaped secret under an innocuous key.
  // The configurations went through it above, and it takes the most time of all.
  const hidden = hideInError({ ...context, failingVertices: failingVertices.map((v) => ({ ...v, config: null })) }, isNoCredential) as typeof context;
  hidden.failingVertices = hidden.failingVertices.map((v, i) => ({ ...v, config: failingVertices[i].config }));
  return withinLimits(redactSecretsDeep({ ...hidden, componentNotes: input.componentNotes }) as DiagnosisContext, steps.length);
}

/** One entry for each step, however many iterations of a loop failed in it. */
function failingSteps(rows: FlowRunVertexResultDTO[]): Array<Omit<DiagnosisFailingVertex, 'config'>> {
  const steps = new Map<string, Omit<DiagnosisFailingVertex, 'config'>>();
  for (const v of rows) {
    if (v.status !== VertexResultStatusENUM.FAILED && v.status !== VertexResultStatusENUM.TIMED_OUT) continue;
    let step = steps.get(v.vertexId);
    if (!step) steps.set(v.vertexId, (step = { vertexId: v.vertexId, componentId: v.componentId, failures: [] }));
    const [status, code]: [string, string | null] = [v.status, v.error?.code ?? null];
    let failure = step.failures.find((f) => f.status === status && f.code === code);
    if (!failure) {
      if (step.failures.length >= MAX_FAILURE_KINDS) continue;
      step.failures.push((failure = { status, code, count: 0, samples: [] }));
    }
    failure.count++;
    if (failure.samples.length < MAX_SAMPLES) {
      failure.samples.push({ loopIteration: v.loopIterationPath ?? null, error: v.error ?? null, inputSummary: v.inputSummary ?? null, outputSummary: v.outputSummary ?? null });
    }
  }
  return [...steps.values()];
}

const sizeOf = (value: unknown): number => JSON.stringify(value)?.length ?? 0;

function cutTexts(value: unknown, max: number): unknown {
  // Not between the two halves of a character.
  if (typeof value === 'string') {
    const [text, before] = withoutNote(value);
    return text.length <= max ? value : `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}… (${before + text.length - max} characters left out)`;
  }
  if (Array.isArray(value)) return value.map((v) => cutTexts(v, max));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, cutTexts(v, max)]));
  return value;
}

/** `value` in at most `max` characters of JSON: its long texts cut, and if that is not enough, only the fields that fit. */
function cutTo<T>(value: T, max: number): T {
  for (const text of [4_000, 1_000, 200]) {
    if (sizeOf(value) <= max) return value;
    value = cutTexts(value, text) as T;
  }
  if (sizeOf(value) <= max) return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return cutTexts(JSON.stringify(value), Math.floor(max / 2) - 50) as T;
  const note = { leftOut: 'the other fields, for their size' };
  const kept: Record<string, unknown> = {};
  let size = sizeOf(note);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const more = sizeOf({ [k]: v });
    if (size + more > max) continue;
    size += more;
    kept[k] = v;
  }
  return { ...kept, ...note } as T;
}

/** The first of `items` that fit into `max` characters. */
function firstOf<T>(items: T[], max: number): T[] {
  let size = 0;
  const end = items.findIndex((item) => (size += sizeOf(item) + 1) > max);
  return end === -1 ? items : items.slice(0, end);
}

function withinLimits(context: DiagnosisContext, stepsThatFailed: number): DiagnosisContext {
  const steps = context.failingVertices.map((step) => ({
    ...step,
    config: cutTo(step.config, MAX_STEP_CHARS.config),
    failures: step.failures.map((failure) => ({ ...failure, samples: failure.samples.map((sample) => cutTo(sample, MAX_STEP_CHARS.sample)) })),
  }));
  const failingVertices = firstOf(steps, MAX_CHARS.steps);
  const notes = failingVertices.filter(({ componentId }) => context.componentNotes[componentId]).map(({ componentId }): [string, DiagnosisComponentNote] => [componentId, cutTo(context.componentNotes[componentId], MAX_CHARS.notes / 2)]);
  const leftOut = stepsThatFailed - failingVertices.length;
  return {
    runSummary: { ...context.runSummary, error: cutTo(context.runSummary.error, MAX_CHARS.runError) },
    failingVertices,
    ...(leftOut && { failingVerticesLeftOut: leftOut }),
    graphSummary: graphWithinLimit(context.graphSummary, new Set(failingVertices.map((v) => v.vertexId))),
    componentNotes: Object.fromEntries(firstOf([...new Map(notes)], MAX_CHARS.notes)),
  };
}

/** The whole graph if it fits. Else what is around the failing steps: they, their neighbours, and so on. */
function graphWithinLimit({ nodes, edges }: DiagnosisGraphSummary, failing: ReadonlySet<string>): DiagnosisGraphSummary {
  const neighbours = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const { source, target } of edges) {
    neighbours.get(source)?.push(target);
    neighbours.get(target)?.push(source);
  }
  const byId = new Map(nodes.map((n) => [n.id, { ...n, label: cutTexts(n.label, 200) as string }]));
  // Grows while it is walked. The other nodes at the end: a part that is not connected.
  const nearestFirst = new Set([...failing].filter((id) => byId.has(id)));
  for (const id of nearestFirst) for (const next of neighbours.get(id) ?? []) if (byId.has(next)) nearestFirst.add(next);
  for (const { id } of nodes) nearestFirst.add(id);

  const kept = new Set<string>();
  let size = 0;
  for (const id of nearestFirst) {
    const degree = (neighbours.get(id) ?? []).filter((other) => kept.has(other)).length;
    size += sizeOf(byId.get(id)) + 1 + degree * (sizeOf({ source: id, target: id }) + 1);
    if (size > MAX_CHARS.graph) break;
    kept.add(id);
  }
  return {
    nodes: [...byId.values()].filter((n) => kept.has(n.id)),
    edges: edges.filter((e) => kept.has(e.source) && kept.has(e.target)),
    ...(kept.size < byId.size && { nodesLeftOut: byId.size - kept.size }),
  };
}
