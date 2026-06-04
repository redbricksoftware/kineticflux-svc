// svc/src/cost/cost-estimator.service.ts
import { Injectable, Optional } from '@nestjs/common';
import type { FlowGraph, FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/cost/component-cost-contract.dto';
import type { CostEstimateRequestDTO, CostEstimateResponseDTO, CostEstimateVertexDTO } from '@kineticflux/shared-dto/cost/cost-estimate.dto';
import { propagateSizes, type SizePropagationResult } from './size-propagation.js';
import { estimateAgentCost, estimateLlmHandleCost, estimateToolCost, estimatePassthroughCost, estimateApiCallCost } from './handlers/index.js';
import type { CostRangeStringified } from './handlers/types.js';
import { estimateTokensFromSchema } from './estimate-tokens-from-schema.js';
import { estimateLlmCallCost } from './estimate-llm-call-cost.js';
import { PricingCacheService } from './pricing-cache.service.js';
import { charsToTokens, countTokens } from './tokenizer.js';

const DEFAULT_MAX_OUT_TOKENS = 4096;

function nodeData(n: FlowNode): Record<string, unknown> {
  return n.data ?? {};
}

function getComponentId(node: FlowNode): string | null {
  const v = nodeData(node)['componentId'];
  return typeof v === 'string' ? v : null;
}

function findUpstreamLlm(agentVertexId: string, flowData: FlowGraph, manifestById: Record<string, ComponentManifestDTO>): { node: FlowNode; manifest: ComponentManifestDTO } | null {
  for (const e of flowData.edges ?? []) {
    if (e.target !== agentVertexId) continue;
    if ((e.targetHandle ?? null) !== 'llm') continue;
    const upstream = (flowData.nodes ?? []).find((n) => n.id === e.source);
    if (!upstream) continue;
    const componentId = getComponentId(upstream);
    if (!componentId) continue;
    const m = manifestById[componentId];
    if (m?.costContract?.kind === 'llmHandle') return { node: upstream, manifest: m };
  }
  return null;
}

function asInt(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && v.length > 0) {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.floor(n);
  }
  return fallback;
}

/**
 * Mixed-strategy tokenization (per spec §5.4):
 *   - Literal-string inputs: tokenize directly via js-tiktoken (exact for OpenAI;
 *     ~5-15% for Claude via cl100k_base proxy).
 *   - Upstream-flowed inputs (sample-derived char counts): convert via the
 *     encoding-aware chars/token ratio.
 *
 * Returns { cacheableTokens, freshTokens } split based on contract.cacheableInputs.
 * When cacheableInputs is absent/empty, all tokens go to freshTokens.
 * Tool tokens always go to freshTokens (× toolGrowthFactor).
 */
function computeBaseTokens(
  agentNode: FlowNode,
  agentVertexId: string,
  contract: Extract<ComponentCostContractDTO, { kind: 'agent' }>,
  flowData: FlowGraph,
  outputCharSize: Map<string, number>,
  modelId: string,
): { cacheableTokens: number; freshTokens: number } {
  const data = nodeData(agentNode);
  const cacheableInputs = new Set(contract.cacheableInputs ?? []);

  let cacheableTokens = 0;
  let freshTokens = 0;

  const inboundByTargetHandle = new Map<string, string[]>();
  for (const e of flowData.edges ?? []) {
    if (e.target !== agentVertexId) continue;
    const handle = String(e.targetHandle ?? '');
    const list = inboundByTargetHandle.get(handle) ?? [];
    list.push(e.source);
    inboundByTargetHandle.set(handle, list);
  }

  for (const inputName of contract.promptInputs) {
    const sources = inboundByTargetHandle.get(inputName) ?? [];
    let tokens = 0;
    if (sources.length > 0) {
      for (const s of sources) {
        tokens += charsToTokens(outputCharSize.get(s) ?? 0, modelId);
      }
    } else {
      const literal = data[inputName];
      if (typeof literal === 'string') tokens += countTokens(literal, modelId);
    }
    if (cacheableInputs.has(inputName)) {
      cacheableTokens += tokens;
    } else {
      freshTokens += tokens;
    }
  }

  // Tools contribution (each connected tool-emitting vertex × growth, in tokens).
  // Tool tokens are always fresh (not cacheable).
  const toolSources = inboundByTargetHandle.get('tools') ?? [];
  for (const s of toolSources) {
    freshTokens += charsToTokens(outputCharSize.get(s) ?? 0, modelId) * contract.toolGrowthFactor;
  }

  return { cacheableTokens, freshTokens };
}

function add6(a: string, b: string): string {
  return (parseFloat(a) + parseFloat(b)).toFixed(6);
}

/** Internal type used for Loop body tracking. */
type LoopBody = { bodyVertexIds: Set<string>; iterations: number; source: 'override' | 'sample' | 'default' };

/** Extended input type that includes server-merged sampleArrayLengthsByLoopVertexId. */
type CostEstimateRequestWithArrayLengths = CostEstimateRequestDTO & {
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
    return propagateSizes(flowData, this.manifestById, sampleSizesByVertexId);
  }

  estimate(input: CostEstimateRequestWithArrayLengths, precomputedSizes?: SizePropagationResult): CostEstimateResponseDTO {
    const { flowData, sampleSizesByVertexId } = input;
    const sizes = precomputedSizes ?? this.propagate(flowData, sampleSizesByVertexId);

    const perVertex: CostEstimateVertexDTO[] = [];
    const warnings: string[] = [];

    // ---- Loop body-subgraph detection ----
    // For each Loop vertex: BFS from the Loop node to find body vertices,
    // resolve iteration count (override > sample > default), then post-multiply
    // those vertices' costs after the per-vertex dispatch.

    // Pre-index outbound edges by source for O(V+E) BFS instead of O(V×E).
    const outboundEdgesBySource = new Map<string, (typeof flowData.edges)[number][]>();
    for (const e of flowData.edges ?? []) {
      const list = outboundEdgesBySource.get(e.source) ?? [];
      list.push(e);
      outboundEdgesBySource.set(e.source, list);
    }

    const loopBodyByVertexId = new Map<string, LoopBody[]>();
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

      // BFS over outbound edges; stop traversing edges that lead into endVertexId (the body's terminator).
      const visited = new Set<string>();
      const queue: string[] = [node.id];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const e of outboundEdgesBySource.get(cur) ?? []) {
          if (e.target === endVertexId) continue;
          if (visited.has(e.target)) continue;
          visited.add(e.target);
          queue.push(e.target);
        }
      }
      visited.delete(node.id);

      // Resolve iteration count: override > sample array length > contract default.
      const override = input.iterationsByLoopVertexId?.[node.id];
      let iterations: number;
      let source: 'override' | 'sample' | 'default';

      if (override != null && Number.isFinite(override)) {
        iterations = Math.max(0, Math.min(100_000, Math.floor(override)));
        source = 'override';
      } else if (input.sampleArrayLengthsByLoopVertexId?.[node.id] != null) {
        const n = input.sampleArrayLengthsByLoopVertexId[node.id];
        iterations = Math.max(0, Math.min(100_000, Math.floor(n)));
        source = 'sample';
        if (n > 100_000) warnings.push(`Loop vertex ${node.id}: sampled iteration count ${n} exceeds 100K; clamped to 100K. Real cost may differ.`);
        if (n === 0) warnings.push(`Loop vertex ${node.id}: sampled iteration count = 0; body cost shown as zero`);
      } else {
        iterations = contract.defaultIterations;
        source = 'default';
        warnings.push(`Loop vertex ${node.id}: iteration count guessed at ${iterations}; supply a sample or override for accuracy`);
      }

      const body: LoopBody = { bodyVertexIds: visited, iterations, source };
      loopIterationsByVertexId.set(node.id, body);
      for (const bv of visited) {
        const list = loopBodyByVertexId.get(bv) ?? [];
        list.push(body);
        loopBodyByVertexId.set(bv, list);
      }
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
          const upstream = findUpstreamLlm(node.id, flowData, this.manifestById);
          if (!upstream) {
            cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
            warnings.push(`Agent vertex ${node.id}: no LlmComponent connected; cost not estimated`);
            break;
          }
          const upstreamData = nodeData(upstream.node);
          const llmContract = upstream.manifest.costContract as Extract<ComponentCostContractDTO, { kind: 'llmHandle' }>;
          const modelIdRaw = upstreamData[llmContract.modelFrom];
          resolvedModelId = typeof modelIdRaw === 'string' ? modelIdRaw : null;

          const maxIterations = asInt(nodeData(node)[contract.iterationsFrom], 1);
          const maxOutTokens = asInt(upstreamData['maxTokens'], DEFAULT_MAX_OUT_TOKENS);

          const { cacheableTokens, freshTokens } = resolvedModelId ? computeBaseTokens(node, node.id, contract, flowData, sizes.outputCharSize, resolvedModelId) : { cacheableTokens: 0, freshTokens: 0 };

          const expectedItersOverride = input.expectedIterationsByAgentVertexId?.[node.id];
          const effectiveContract = expectedItersOverride != null ? { ...contract, expectedIterations: Math.max(0, Math.floor(expectedItersOverride)) } : contract;

          cost = estimateAgentCost({
            contract: effectiveContract,
            modelId: resolvedModelId,
            maxOutTokens,
            maxIterations,
            cacheableTokens,
            freshTokens,
            lookupPricing: (id) => this.pricingCache.lookup(id),
          });
          if (cost.warning) {
            warnings.push(`Agent vertex ${node.id}: ${cost.warning}`);
          }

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
          const upstream = findUpstreamLlm(node.id, flowData, this.manifestById);
          if (!upstream) {
            cost = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
            warnings.push(`LlmExtract vertex ${node.id}: no LlmComponent connected; cost not estimated`);
            break;
          }
          const upstreamData = nodeData(upstream.node);
          const llmContract = upstream.manifest.costContract as Extract<ComponentCostContractDTO, { kind: 'llmHandle' }>;
          const modelIdRaw = upstreamData[llmContract.modelFrom];
          resolvedModelId = typeof modelIdRaw === 'string' ? modelIdRaw : null;

          // Compute base input tokens from promptInputs (literal strings or upstream char sizes).
          let baseTokens = 0;
          if (resolvedModelId) {
            const inboundByTargetHandle = new Map<string, string[]>();
            for (const e of flowData.edges ?? []) {
              if (e.target !== node.id) continue;
              const handle = String(e.targetHandle ?? '');
              const list = inboundByTargetHandle.get(handle) ?? [];
              list.push(e.source);
              inboundByTargetHandle.set(handle, list);
            }
            const data = nodeData(node);
            for (const inputName of contract.promptInputs ?? []) {
              const sources = inboundByTargetHandle.get(inputName) ?? [];
              if (sources.length > 0) {
                for (const s of sources) {
                  baseTokens += charsToTokens(sizes.outputCharSize.get(s) ?? 0, resolvedModelId);
                }
              } else {
                const literal = data[inputName];
                if (typeof literal === 'string') baseTokens += countTokens(literal, resolvedModelId);
              }
            }
          }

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
          if (cost.warning) {
            warnings.push(`LlmExtract vertex ${node.id}: ${cost.warning}`);
          }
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
    // Multiply body vertices' costs by loop iteration counts.
    for (const v of perVertex) {
      const memberships = loopBodyByVertexId.get(v.vertexId) ?? [];
      if (memberships.length === 0) continue;
      const multiplier = memberships.reduce((acc, m) => acc * m.iterations, 1);
      v.lowUsd = (parseFloat(v.lowUsd) * multiplier).toFixed(6);
      v.expectedUsd = (parseFloat(v.expectedUsd) * multiplier).toFixed(6);
      v.highUsd = (parseFloat(v.highUsd) * multiplier).toFixed(6);
      if (parseFloat(v.expectedUsd) >= 100_000) {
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

    let total = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
    for (const v of perVertex) {
      total = {
        lowUsd: add6(total.lowUsd, v.lowUsd),
        expectedUsd: add6(total.expectedUsd, v.expectedUsd),
        highUsd: add6(total.highUsd, v.highUsd),
      };
    }

    return { perVertex, total, warnings };
  }
}
