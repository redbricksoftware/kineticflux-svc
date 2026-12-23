// svc/src/cost/cost-estimator.service.ts
import { Injectable, Optional } from '@nestjs/common';
import type { FlowGraph, FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import type { ComponentManifestDTO, InputDefinitionDTO } from '@kineticflux/shared-dto/components/component.dto';
import { InputTypeENUM } from '@kineticflux/shared-dto/enums/inputType.enum';
import { RESERVED_NOW_REF } from '@kineticflux/shared-dto/template-expressions/date-presets';
import type { Segment } from '@kineticflux/shared-dto/template-expressions/grammar';
import { parseTemplate } from '@kineticflux/shared-dto/template-expressions/parser';
import { joinEdgesOf } from '@kineticflux/shared-dto/flow-graph/deadSteps';
import { loopScopes } from '@kineticflux/shared-dto/flow-graph/loopBody';
import { ModelSourceENUM } from '@kineticflux/shared-dto/enums/modelSource.enum';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/cost/component-cost-contract.dto';
import type { CostEstimateRequestDTO, CostEstimateResponseDTO, CostEstimateVertexDTO } from '@kineticflux/shared-dto/cost/cost-estimate.dto';
import { withDefaultInputs } from './default-inputs.js';
import { RUNNER_SIZE_LIMIT } from './flow-sample-sizes.service.js';
import { asInt, maxOutputTokens, propagateSizes, type SizePropagationResult } from './size-propagation.js';
import { estimateAgentCost, estimateLlmHandleCost, estimateToolCost, estimatePassthroughCost, estimateApiCallCost } from './handlers/index.js';
import type { CostRangeStringified } from './handlers/types.js';
import { estimateTokensFromSchema } from './estimate-tokens-from-schema.js';
import { estimateLlmCallCost } from './estimate-llm-call-cost.js';
import { PricingCacheService } from './pricing-cache.service.js';
import { charsToTokens, TokenBudget } from './tokenizer.js';
import { describeUsd, MAX_USD_AMOUNT_STRING, toUsdAmount } from './usd-amount.js';

/** Hard ceiling on Loop iterations the estimator will multiply by. */
const MAX_LOOP_ITERATIONS = 100_000;

/** The Loop output that drives the body. */
const LOOP_BODY_SOURCE_HANDLE = 'item';

/** Contract arms that name their model-handle input via `modelFrom.handleInput`. */
type ModelHandleContract = Extract<ComponentCostContractDTO, { kind: 'agent' | 'llmCall' }>;

function nodeData(n: FlowNode): Record<string, unknown> {
  return n.data ?? {};
}

function getComponentId(node: FlowNode): string | null {
  const v = nodeData(node)['componentId'];
  return typeof v === 'string' ? v : null;
}

/**
 * The input handle the vertex receives its LlmClient on. Both contract arms
 * carry `modelFrom.handleInput` for exactly this purpose; the 'llm' fallback
 * covers a manifest that shipped without it (manifests are runtime JSON from
 * the runner package, not a compile-time guarantee).
 */
function modelHandleInput(contract: ModelHandleContract): string {
  const declared = contract.modelFrom?.handleInput;
  return typeof declared === 'string' && declared.length > 0 ? declared : 'llm';
}

function findUpstreamLlm(vertexId: string, flowData: FlowGraph, manifestById: Record<string, ComponentManifestDTO>, contract: ModelHandleContract): { node: FlowNode; manifest: ComponentManifestDTO } | null {
  const handle = modelHandleInput(contract);
  for (const e of flowData.edges ?? []) {
    if (e.target !== vertexId) continue;
    if ((e.targetHandle ?? null) !== handle) continue;
    const upstream = (flowData.nodes ?? []).find((n) => n.id === e.source);
    if (!upstream) continue;
    const componentId = getComponentId(upstream);
    if (!componentId) continue;
    const m = manifestById[componentId];
    if (m?.costContract?.kind === 'llmHandle') return { node: upstream, manifest: m };
  }
  return null;
}

/**
 * The managed tier an LlmComponent runs on, or null when it has a model of its own. Its
 * `model` input is not read then, and may still hold an earlier choice. (svc-047-05)
 */
function managedTierOf(llmData: Record<string, unknown>): string | null {
  if (llmData['modelSource'] !== ModelSourceENUM.KF_TIER) return null;
  return typeof llmData['tier'] === 'string' ? llmData['tier'] : 'KF';
}

/** Source vertex ids feeding `vertexId`, indexed by the input handle they land on. */
function inboundSourcesByTargetHandle(vertexId: string, flowData: FlowGraph): Map<string, string[]> {
  const inbound = new Map<string, string[]>();
  for (const e of flowData.edges ?? []) {
    if (e.target !== vertexId) continue;
    const handle = String(e.targetHandle ?? '');
    const list = inbound.get(handle) ?? [];
    list.push(e.source);
    inbound.set(handle, list);
  }
  return inbound;
}

/** About the length of an ISO date and time. */
const DATE_CHARS = 24;

/** The parts of a value the runner resolves as a template; null when it takes it as it is. (svc-047-10) */
function templateOf(value: unknown, input: InputDefinitionDTO | undefined): Segment[] | null {
  if (typeof value !== 'string' || !value.includes('{{') || !input) return null;
  if (input.type !== InputTypeENUM.STRING && input.type !== InputTypeENUM.MULTILINE_STRING && input.type !== InputTypeENUM.DATA) return null;
  if ((input as { templateExpressions?: unknown }).templateExpressions === false) return null;
  const parsed = parseTemplate(value);
  return parsed.ok ? parsed.segments : null;
}

/**
 * Mixed-strategy tokenization (per spec §5.4), shared by the `agent` and
 * `llmCall` arms — both size a prompt the same way and drifted apart when the
 * llmCall arm carried its own copy:
 *   - Literal-string inputs: tokenize directly via js-tiktoken (exact for OpenAI;
 *     ~5-15% for Claude via cl100k_base proxy).
 *   - `{{node.path}}` templates: the size of the output they stand for.
 *   - Upstream-flowed inputs (sample-derived char counts): convert via the
 *     encoding-aware chars/token ratio.
 *
 * Returns { cacheableTokens, freshTokens }, split on `cacheableInputs`. When
 * that is absent/empty — which is every llmCall caller — all tokens are fresh.
 * Tool tokens are always fresh (× toolGrowthFactor); `toolGrowthFactor`
 * undefined means the contract has no tools concept and the handle is ignored.
 */
function tokenizePromptInputs(
  node: FlowNode,
  vertexId: string,
  flowData: FlowGraph,
  outputCharSize: Map<string, number>,
  modelId: string,
  contract: { promptInputs?: readonly string[]; cacheableInputs?: readonly string[]; toolGrowthFactor?: number },
  budget: TokenBudget,
  inputs: readonly InputDefinitionDTO[],
): { unsizedRefs: string[]; cacheableTokens: number; freshTokens: number } {
  const data = nodeData(node);
  const cacheableInputs = new Set(contract.cacheableInputs ?? []);
  const inboundByTargetHandle = inboundSourcesByTargetHandle(vertexId, flowData);

  let cacheableTokens = 0;
  let freshTokens = 0;
  const unsizedRefs: string[] = [];

  for (const inputName of contract.promptInputs ?? []) {
    const sources = inboundByTargetHandle.get(inputName) ?? [];
    let tokens = 0;
    const template = templateOf(
      data[inputName],
      inputs.find((i) => i.name === inputName),
    );
    if (template) {
      // Before the wires: the runner lets a template win over a wire to the same input.
      for (const segment of template) {
        if (segment.kind === 'literal') {
          tokens += budget.countTokens(segment.text, modelId);
        } else if (segment.nodeId === RESERVED_NOW_REF || segment.filters.some((f) => f.name === 'date')) {
          tokens += charsToTokens(DATE_CHARS, modelId);
        } else {
          // Of the whole output: how much of it the path stands for is not known.
          const chars = outputCharSize.get(segment.nodeId) ?? 0;
          if (chars > 0) tokens += charsToTokens(chars, modelId);
          else unsizedRefs.push(`{{${segment.raw.replace(/^\{\{|\}\}$/g, '').trim()}}}`);
        }
      }
    } else if (sources.length > 0) {
      for (const s of sources) {
        tokens += charsToTokens(outputCharSize.get(s) ?? 0, modelId);
      }
    } else {
      const literal = data[inputName];
      if (typeof literal === 'string') tokens += budget.countTokens(literal, modelId);
    }
    if (cacheableInputs.has(inputName)) {
      cacheableTokens += tokens;
    } else {
      freshTokens += tokens;
    }
  }

  if (contract.toolGrowthFactor !== undefined) {
    // Tools contribution (each connected tool-emitting vertex × growth, in tokens).
    for (const s of inboundByTargetHandle.get('tools') ?? []) {
      freshTokens += charsToTokens(outputCharSize.get(s) ?? 0, modelId) * contract.toolGrowthFactor;
    }
  }

  return { cacheableTokens, freshTokens, unsizedRefs };
}

/** Clamp a resolved iteration count into [0, MAX_LOOP_ITERATIONS]; non-finite → 0. */
function clampIterations(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_LOOP_ITERATIONS, Math.floor(n)));
}

/** Internal type used for Loop body tracking. */
type LoopBody = { bodyVertexIds: ReadonlySet<string>; iterations: number; source: 'override' | 'sample' | 'default' };

/** Extended input type that includes what the server adds from the last run. */
type CostEstimateRequestWithArrayLengths = CostEstimateRequestDTO & {
  atLimitVertexIds?: string[];
  sampleArrayLengthsByLoopVertexId?: Record<string, number>;
};

@Injectable()
export class CostEstimatorService {
  private manifestById: Record<string, ComponentManifestDTO>;

  constructor(
    private readonly pricingCache: PricingCacheService,
    @Optional() manifestById?: Record<string, ComponentManifestDTO>,
  ) {
    this.manifestById = manifestById ?? {};
  }

  setManifests(manifestById: Record<string, ComponentManifestDTO>): void {
    this.manifestById = manifestById;
  }

  computeMissingSampleVertexIds(flowData: FlowGraph, sampleSizesByVertexId: Record<string, number>): string[] {
    return this.propagate(flowData, sampleSizesByVertexId).missingSampleVertexIds;
  }

  /** Run propagateSizes once. Callers that need both `missingSampleVertexIds`
   *  AND the per-vertex char sizes (for `estimate`) should call this and pass
   *  the result into `estimate(..., sizes)` to avoid recomputing the same
   *  topo walk twice. */
  propagate(flowData: FlowGraph, sampleSizesByVertexId: Record<string, number>): SizePropagationResult {
    return propagateSizes(withDefaultInputs(flowData, this.manifestById), this.manifestById, sampleSizesByVertexId);
  }

  estimate(input: CostEstimateRequestWithArrayLengths, precomputedSizes?: SizePropagationResult): CostEstimateResponseDTO {
    const sizes = precomputedSizes ?? this.propagate(input.flowData, input.sampleSizesByVertexId);
    const flowData = withDefaultInputs(input.flowData, this.manifestById);

    const perVertex: CostEstimateVertexDTO[] = [];
    const warnings: string[] = [];
    const budget = new TokenBudget();
    for (const { id } of flowData.nodes) {
      if (input.atLimitVertexIds?.includes(id)) warnings.push(`Vertex ${id}: its output had ${RUNNER_SIZE_LIMIT} characters or more in the last run, and more than that is not recorded; enter its size for a better estimate`);
    }
    const warnUnsized = (vertexId: string, name: string, refs: string[]): void => {
      if (refs.length > 0) warnings.push(`${name} vertex ${vertexId}: the size of ${[...new Set(refs)].join(', ')} is not known; not counted`);
    };

    // ---- Loop body-subgraph detection ----
    // For each Loop vertex: find the body vertices (the engine's rule, from shared-dto),
    // resolve iteration count (override > sample > default), then post-multiply
    // those vertices' costs after the per-vertex dispatch.

    const edges = joinEdgesOf({ nodes: flowData.nodes ?? [], edges: flowData.edges ?? [] }, (id) => this.manifestById[id]);
    const loops = (flowData.nodes ?? []).flatMap((node) => {
      const contract = this.manifestById[getComponentId(node) ?? '']?.costContract;
      const endId = contract?.kind === 'loop' ? nodeData(node)[contract.bodyVertexEndIdInput] : undefined;
      return typeof endId === 'string' && endId ? [{ loopId: node.id, endId }] : [];
    });
    const scopes = loopScopes(loops, edges);

    const loopIterationsByVertexId = new Map<string, LoopBody>();

    for (const node of flowData.nodes ?? []) {
      const componentId = getComponentId(node);
      if (!componentId) continue;
      const manifest = this.manifestById[componentId];
      if (manifest?.costContract?.kind !== 'loop') continue;
      const contract = manifest.costContract;

      const endVertexId = nodeData(node)[contract.bodyVertexEndIdInput];
      if (typeof endVertexId !== 'string' || !endVertexId) {
        warnings.push(`Loop vertex ${node.id}: no paired LoopEnd; iterations not applied`);
        continue;
      }

      const steps = scopes.bodyOf(node.id);
      const reachesEnd = edges.some((e) => e.to === endVertexId && (steps.has(e.from) || (e.from === node.id && e.output === LOOP_BODY_SOURCE_HANDLE)));
      const bodyVertexIds: ReadonlySet<string> = reachesEnd ? steps : new Set();
      if (!reachesEnd) {
        // Same condition the engine rejects the graph on at run time
        // (`subGraphFrom: end vertex … is not reachable from start.item`).
        warnings.push(`Loop vertex ${node.id}: no body sub-graph found between the '${LOOP_BODY_SOURCE_HANDLE}' handle and LoopEnd ${endVertexId}; body cost not multiplied`);
      }

      // Resolve iteration count: override > sample array length > contract default.
      // Each source is checked for finiteness first: a NaN/Infinity here becomes
      // the multiplier below, and `(cost * NaN).toFixed(6)` is the string "NaN",
      // which violates the response DTO's money contract.
      const override = input.iterationsByLoopVertexId?.[node.id];
      const sampled = input.sampleArrayLengthsByLoopVertexId?.[node.id];
      let iterations: number;
      let source: 'override' | 'sample' | 'default';

      if (typeof override === 'number' && Number.isFinite(override)) {
        iterations = clampIterations(override);
        source = 'override';
        if (override > MAX_LOOP_ITERATIONS) warnings.push(`Loop vertex ${node.id}: iteration override ${override} exceeds 100K; clamped to 100K. Real cost may differ.`);
      } else if (typeof sampled === 'number' && Number.isFinite(sampled)) {
        iterations = clampIterations(sampled);
        source = 'sample';
        if (sampled > MAX_LOOP_ITERATIONS) warnings.push(`Loop vertex ${node.id}: sampled iteration count ${sampled} exceeds 100K; clamped to 100K. Real cost may differ.`);
        if (sampled === 0) warnings.push(`Loop vertex ${node.id}: sampled iteration count = 0; body cost shown as zero`);
      } else {
        iterations = clampIterations(contract.defaultIterations);
        source = 'default';
        warnings.push(`Loop vertex ${node.id}: iteration count guessed at ${iterations}; supply a sample or override for accuracy`);
      }

      const body: LoopBody = { bodyVertexIds, iterations, source };
      loopIterationsByVertexId.set(node.id, body);
    }

    // ---- Per-vertex cost dispatch ----
    for (const node of flowData.nodes ?? []) {
      const componentId = getComponentId(node);
      if (!componentId) continue;
      const manifest = this.manifestById[componentId];
      if (!manifest?.costContract) continue;

      const contract = manifest.costContract;
      let cost: CostRangeStringified;
      let resolvedModelId: string | null = null;
      let llmVendor: string | null = null;
      let inputTokens: string | null = null;
      let outputTokens: string | null = null;
      let agentExpectedIterations: number | null = null;
      let agentMaxIterations: number | null = null;
      let cacheableInputTokens: string | null = null;
      let freshInputTokens: string | null = null;

      switch (contract.kind) {
        case 'agent': {
          const upstream = findUpstreamLlm(node.id, flowData, this.manifestById, contract);
          if (!upstream) {
            cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
            warnings.push(`${manifest.name} vertex ${node.id}: no LlmComponent connected; cost not estimated`);
            break;
          }
          const upstreamData = nodeData(upstream.node);
          const tier = managedTierOf(upstreamData);
          if (tier) {
            cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
            warnings.push(`${manifest.name} vertex ${node.id}: the cost of the managed ${tier} tier is not estimated; shown as $0`);
            break;
          }
          const llmContract = upstream.manifest.costContract as Extract<ComponentCostContractDTO, { kind: 'llmHandle' }>;
          const modelIdRaw = upstreamData[llmContract.modelFrom];
          resolvedModelId = typeof modelIdRaw === 'string' ? modelIdRaw : null;

          const maxIterations = asInt(nodeData(node)[contract.iterationsFrom], 1);
          const maxOutTokens = maxOutputTokens(upstreamData);

          const { cacheableTokens, freshTokens, unsizedRefs } = resolvedModelId
            ? tokenizePromptInputs(node, node.id, flowData, sizes.outputCharSize, resolvedModelId, contract, budget, manifest.inputs)
            : { cacheableTokens: 0, freshTokens: 0, unsizedRefs: [] };
          warnUnsized(node.id, manifest.name, unsizedRefs);

          const expectedItersOverride = input.expectedIterationsByAgentVertexId?.[node.id];
          const effectiveContract = typeof expectedItersOverride === 'number' && Number.isFinite(expectedItersOverride) ? { ...contract, expectedIterations: Math.max(0, Math.floor(expectedItersOverride)) } : contract;

          cost = estimateAgentCost({
            contract: effectiveContract,
            modelId: resolvedModelId,
            maxOutTokens,
            maxIterations,
            cacheableTokens,
            freshTokens,
            lookupPricing: (id) => this.pricingCache.lookup(id),
          });

          // Surface token breakdown for the web CostEstimator widget.
          llmVendor = upstream.manifest.vendor ?? null;
          agentExpectedIterations = effectiveContract.expectedIterations;
          agentMaxIterations = maxIterations;
          cacheableInputTokens = String(Math.floor(cacheableTokens));
          freshInputTokens = String(Math.floor(freshTokens));
          inputTokens = String(Math.floor(cacheableTokens + freshTokens));
          outputTokens = String(maxOutTokens);
          break;
        }
        case 'llmHandle':
          cost = estimateLlmHandleCost();
          break;
        case 'tool':
          cost = estimateToolCost();
          break;
        case 'passthrough':
          cost = estimatePassthroughCost();
          break;
        case 'apiCall':
          cost = estimateApiCallCost({ pricePerCallMicros: contract.pricePerCallMicros });
          break;
        case 'llmCall': {
          const upstream = findUpstreamLlm(node.id, flowData, this.manifestById, contract);
          if (!upstream) {
            cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
            warnings.push(`${manifest.name} vertex ${node.id}: no LlmComponent connected; cost not estimated`);
            break;
          }
          const upstreamData = nodeData(upstream.node);
          const tier = managedTierOf(upstreamData);
          if (tier) {
            cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
            warnings.push(`${manifest.name} vertex ${node.id}: the cost of the managed ${tier} tier is not estimated; shown as $0`);
            break;
          }
          const llmContract = upstream.manifest.costContract as Extract<ComponentCostContractDTO, { kind: 'llmHandle' }>;
          const modelIdRaw = upstreamData[llmContract.modelFrom];
          resolvedModelId = typeof modelIdRaw === 'string' ? modelIdRaw : null;

          // Base input tokens from promptInputs — same tokenization the agent arm
          // uses; this arm declares no cacheableInputs and no tools, so it is all fresh.
          const prompt = resolvedModelId ? tokenizePromptInputs(node, node.id, flowData, sizes.outputCharSize, resolvedModelId, contract, budget, manifest.inputs) : { freshTokens: 0, unsizedRefs: [] };
          const baseTokens = prompt.freshTokens;
          warnUnsized(node.id, manifest.name, prompt.unsizedRefs);

          // schemaInput/retryFactor are optional on the llmCall arm: single-shot
          // callers (LlmExtract) supply them; a model-handle router (LlmRouter)
          // omits them — no schema to size, no retry.
          const schemaVal = contract.schemaInput != null ? nodeData(node)[contract.schemaInput] : undefined;
          const outputTokensEst = estimateTokensFromSchema(schemaVal);

          cost = estimateLlmCallCost({
            modelId: resolvedModelId,
            inputTokens: baseTokens,
            outputTokens: outputTokensEst,
            retryFactor: contract.retryFactor ?? 1,
            lookupPricing: (id) => this.pricingCache.lookup(id),
          });
          llmVendor = upstream.manifest.vendor ?? null;
          inputTokens = String(Math.floor(baseTokens));
          outputTokens = String(outputTokensEst);
          break;
        }
        case 'dbCall':
          // DatabaseQuery makes no model call — $0 direct cost. Its row-data
          // output size is handled by size-propagation (the dbCall arm carries
          // outputSize), so downstream LLM vertices still see the right input size.
          cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
          break;
        case 'embeddingCall':
        case 'ragCall':
          // Embedding / RAG model pricing is not wired into the estimator yet.
          // Report $0 with a warning instead of throwing — these previously rode
          // an `any` cast and would have hit the default arm (runtime throw) once
          // typed. TODO: wire embedding-model pricing into the estimate.
          cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
          warnings.push(`${manifest.name} vertex ${node.id}: ${contract.kind} cost not yet estimated (embedding/RAG pricing pending); shown as $0`);
          break;
        case 'loop':
          // Loop vertices themselves have $0 direct cost; they are represented
          // as a reporting row emitted after the body multiplier pass below.
          continue;
        default: {
          const _exhaustive: never = contract;
          void _exhaustive;
          throw new Error(`unknown costContract.kind: ${(contract as { kind: string }).kind}`);
        }
      }

      // One place where a handler-reported warning becomes a user-facing one, so
      // every arm surfaces its clamps and unknown-model notes the same way.
      if (cost.warning) {
        warnings.push(`${manifest.name} vertex ${node.id}: ${cost.warning}`);
      }

      perVertex.push({
        vertexId: node.id,
        componentName: manifest.name,
        lowUsd: cost.lowUsd,
        expectedUsd: cost.expectedUsd,
        highUsd: cost.highUsd,
        resolvedModelId,
        llmVendor,
        inputTokens,
        outputTokens,
        agentExpectedIterations,
        agentMaxIterations,
        cacheableInputTokens,
        freshInputTokens,
      });
    }

    // ---- Loop multiplier post-process ----
    // Multiply body vertices' costs by loop iteration counts. Nested loops
    // compound (100K per level), so this is where an ordinary graph can drive a
    // value past numeric(12,6) — and past 1e21, where toFixed() switches to
    // exponential notation and breaks the response DTO's money regex outright.
    for (const v of perVertex) {
      // A step runs in every scope that can start it: once in the flow, and once per item
      // of a loop, times those of the loops around that.
      const runsIn = scopes.scopesOf(v.vertexId).map((scope) => {
        const around = scopes.loopsAround(scope).flatMap((id) => loopIterationsByVertexId.get(id) ?? []);
        return around.filter((l) => l.bodyVertexIds.has(v.vertexId)).reduce((acc, l) => acc * l.iterations, 1);
      });
      const multiplier = runsIn.reduce((acc, n) => acc + n, 0);
      if (multiplier === 1) continue;
      const rawExpected = parseFloat(v.expectedUsd) * multiplier;
      const low = toUsdAmount(parseFloat(v.lowUsd) * multiplier);
      const expected = toUsdAmount(rawExpected);
      const high = toUsdAmount(parseFloat(v.highUsd) * multiplier);
      v.lowUsd = low.usd;
      v.expectedUsd = expected.usd;
      v.highUsd = high.usd;
      if (low.clamped || expected.clamped || high.clamped) {
        warnings.push(`Vertex ${v.vertexId}: estimated cost ${describeUsd(rawExpected)} after Loop iteration multiplication exceeds the ${MAX_USD_AMOUNT_STRING} reporting ceiling; shown clamped — verify iteration counts.`);
      } else if (parseFloat(v.expectedUsd) >= 100_000) {
        warnings.push(`Vertex ${v.vertexId}: estimated cost exceeds $100,000 after Loop iteration multiplication; verify iteration counts.`);
      }
    }

    // ---- Emit per-Loop reporting rows (AFTER multiplier; $0 cost rows) ----
    for (const node of flowData.nodes ?? []) {
      const body = loopIterationsByVertexId.get(node.id);
      if (!body) continue;
      const manifest = this.manifestById[getComponentId(node) ?? ''];
      perVertex.push({
        vertexId: node.id,
        componentName: manifest?.name ?? 'Loop',
        lowUsd: '0.000000',
        expectedUsd: '0.000000',
        highUsd: '0.000000',
        resolvedModelId: null,
        llmVendor: null,
        inputTokens: null,
        outputTokens: null,
        loopIterationsUsed: body.iterations,
        loopIterationsSource: body.source,
      });
    }

    perVertex.sort((a, b) => parseFloat(b.highUsd) - parseFloat(a.highUsd));

    // Totals carry the same numeric(12,6) contract as the rows, and several
    // clamped rows still sum past the ceiling.
    let lowTotal = 0;
    let expectedTotal = 0;
    let highTotal = 0;
    for (const v of perVertex) {
      lowTotal += parseFloat(v.lowUsd);
      expectedTotal += parseFloat(v.expectedUsd);
      highTotal += parseFloat(v.highUsd);
    }
    const lowAmount = toUsdAmount(lowTotal);
    const expectedAmount = toUsdAmount(expectedTotal);
    const highAmount = toUsdAmount(highTotal);
    if (lowAmount.clamped || expectedAmount.clamped || highAmount.clamped) {
      warnings.push(`Total estimated cost ${describeUsd(expectedTotal)} exceeds the ${MAX_USD_AMOUNT_STRING} reporting ceiling; the total is shown clamped.`);
    }
    const total = { lowUsd: lowAmount.usd, expectedUsd: expectedAmount.usd, highUsd: highAmount.usd };

    return { perVertex, total, warnings };
  }
}
