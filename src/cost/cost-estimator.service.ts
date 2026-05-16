// svc/src/cost/cost-estimator.service.ts
import { Injectable, Optional } from '@nestjs/common';
import type { FlowGraph, FlowNode } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/dist/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/dist/cost/component-cost-contract.dto';
import type { CostEstimateRequestDTO, CostEstimateResponseDTO, CostEstimateVertexDTO } from '@kineticflux/shared-dto/dist/cost/cost-estimate.dto';
import { propagateSizes, type SizePropagationResult } from './size-propagation';
import { estimateAgentCost, estimateLlmHandleCost, estimateToolCost, estimatePassthroughCost, estimateApiCallCost } from './handlers';
import type { CostRangeStringified } from './handlers/types';
import { estimateTokensFromSchema } from './estimate-tokens-from-schema';
import { estimateLlmCallCost } from './estimate-llm-call-cost';
import { PricingCacheService } from './pricing-cache.service';
import { charsToTokens, countTokens } from './tokenizer';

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
 */
function computeBaseTokens(agentNode: FlowNode, agentVertexId: string, contract: Extract<ComponentCostContractDTO, { kind: 'agent' }>, flowData: FlowGraph, outputCharSize: Map<string, number>, modelId: string): number {
  const data = nodeData(agentNode);
  let baseTokens = 0;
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
    if (sources.length > 0) {
      for (const s of sources) {
        baseTokens += charsToTokens(outputCharSize.get(s) ?? 0, modelId);
      }
    } else {
      const literal = data[inputName];
      if (typeof literal === 'string') baseTokens += countTokens(literal, modelId);
    }
  }
  // tools contribution (each connected tool-emitting vertex × growth, in tokens).
  const toolSources = inboundByTargetHandle.get('tools') ?? [];
  for (const s of toolSources) {
    baseTokens += charsToTokens(outputCharSize.get(s) ?? 0, modelId) * contract.toolGrowthFactor;
  }
  return baseTokens;
}

function add6(a: string, b: string): string {
  return (parseFloat(a) + parseFloat(b)).toFixed(6);
}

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

  estimate(input: CostEstimateRequestDTO, precomputedSizes?: SizePropagationResult): CostEstimateResponseDTO {
    const { flowData, sampleSizesByVertexId } = input;
    const sizes = precomputedSizes ?? this.propagate(flowData, sampleSizesByVertexId);

    const perVertex: CostEstimateVertexDTO[] = [];
    const warnings: string[] = [];

    // Loop warning: if any vertex's componentId is core.loop, emit one global warning.
    const hasLoop = (flowData.nodes ?? []).some((n) => getComponentId(n) === 'core.loop');
    if (hasLoop) {
      warnings.push('Flow contains Loop components; cost shown is per single iteration. Multiply by your expected iteration count.');
    }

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
          // Tokenize once for both the cost handler and the budget-check surface.
          // Spec §5.5.a: cost-estimator.service computes tokens; the handler
          // consumes baseTokens directly (no internal /4).
          const baseTokens = resolvedModelId ? computeBaseTokens(node, node.id, contract, flowData, sizes.outputCharSize, resolvedModelId) : 0;

          cost = estimateAgentCost({
            contract,
            modelId: resolvedModelId,
            maxOutTokens,
            maxIterations,
            baseTokens,
            lookupPricing: (id) => this.pricingCache.lookup(id),
          });
          if (cost.warning) {
            warnings.push(`Agent vertex ${node.id}: ${cost.warning}`);
          }
          // Surface the inputs to the budget-check verdict the web/ CostEstimator
          // widget needs. inputTokens is the real tokenizer count (was chars/4).
          llmVendor = upstream.manifest.vendor ?? null;
          inputTokens = String(Math.floor(baseTokens));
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
          cost = estimateApiCallCost({ pricePerCallUsd: contract.pricePerCallUsd });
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
            for (const inputName of contract.promptInputs) {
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

          const schemaVal = nodeData(node)[contract.schemaInput];
          const outputTokensEst = estimateTokensFromSchema(schemaVal);

          cost = estimateLlmCallCost({
            modelId: resolvedModelId,
            inputTokens: baseTokens,
            outputTokens: outputTokensEst,
            retryFactor: contract.retryFactor,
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
