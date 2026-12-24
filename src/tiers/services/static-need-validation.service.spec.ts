import { COMPONENT_NODE_TYPE, TierKeyENUM } from '@kineticflux/shared-dto';
import type { FlowEdge, FlowGraph, FlowNode } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO, TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import { StaticNeedValidationService, candidateCapabilityKey, candidateMeetsStaticNeeds, validateStaticTierNeeds } from './static-need-validation.service.js';

function node(id: string, componentId: string, data: Record<string, unknown> = {}): FlowNode {
  return { id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId, ...data } };
}
function edge(id: string, source: string, target: string, sourceHandle: string, targetHandle: string): FlowEdge {
  return { id, source, target, sourceHandle, targetHandle };
}
function graph(nodes: FlowNode[], edges: FlowEdge[]): FlowGraph {
  return { nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } };
}

const FLOOR_NONE = { minContextTokens: 100_000, requiresToolCalling: false, requiresStructuredOutput: false, requiresStreaming: true, requiresVision: false };

const CAP_FULL: ModelCapabilityDTO = { maxContextTokens: 200_000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
const CAP_NO_TOOLS: ModelCapabilityDTO = { ...CAP_FULL, supportsToolCalling: false };
const CAP_NO_STRUCTURED: ModelCapabilityDTO = { ...CAP_FULL, supportsStructuredOutput: false };

function tierView(overrides: Partial<TierRoutingViewDTO> = {}): TierRoutingViewDTO {
  return {
    tierKey: TierKeyENUM.FOCUS,
    version: '1.0',
    status: 'PUBLISHED',
    candidates: [
      { provider: 'anthropic', modelSlug: 'sonnet' },
      { provider: 'openai', modelSlug: 'gpt5' },
    ],
    capabilityFloor: FLOOR_NONE,
    slaProfile: { targetLatencyP50Ms: 1000, targetLatencyP95Ms: 3000 },
    ...overrides,
  };
}

/** Builds a `capabilitiesByCandidate` map from [provider, modelSlug, capabilities] triples, using the same key fn the source uses. */
function capsMap(entries: Array<[string, string, ModelCapabilityDTO]>): Map<string, ModelCapabilityDTO> {
  return new Map(entries.map(([provider, modelSlug, cap]) => [candidateCapabilityKey(provider, modelSlug), cap]));
}

const BOTH_FULL = capsMap([
  ['anthropic', 'sonnet', CAP_FULL],
  ['openai', 'gpt5', CAP_FULL],
]);
const BOTH_NO_TOOLS = capsMap([
  ['anthropic', 'sonnet', CAP_NO_TOOLS],
  ['openai', 'gpt5', CAP_NO_TOOLS],
]);
const PRIMARY_TOOLS_BACKUP_NOT = capsMap([
  ['anthropic', 'sonnet', CAP_FULL], // primary: full capability
  ['openai', 'gpt5', CAP_NO_TOOLS], // backup: weaker
]);
const BOTH_NO_STRUCTURED = capsMap([
  ['anthropic', 'sonnet', CAP_NO_STRUCTURED],
  ['openai', 'gpt5', CAP_NO_STRUCTURED],
]);
const PRIMARY_STRUCTURED_BACKUP_NOT = capsMap([
  ['anthropic', 'sonnet', CAP_FULL],
  ['openai', 'gpt5', CAP_NO_STRUCTURED],
]);

// llm(KF_TIER, FOCUS) -> agent, with a tools edge wired in.
function llmAgentGraph(llmData: Record<string, unknown> = {}): FlowGraph {
  const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS', ...llmData });
  const agent = node('agent-1', 'kineticflux.agent');
  const toolNode = node('tool-1', 'kineticflux.current-date');
  return graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
}

describe('validateStaticTierNeeds', () => {
  it('blocks (mentions "tool calling") when an Agent has tools bound and ZERO published candidates support tool calling', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [tierView()], BOTH_NO_TOOLS);
    expect(errors).toHaveLength(1);
    expect(errors[0].vertexId).toBe('llm-1');
    expect(errors[0].missing).toEqual(['tools']);
    expect(errors[0].message).toMatch(/tool calling/i);
  });

  it('passes when AT LEAST ONE candidate supports tool calling — the normal "capable primary + weaker backup" authoring pattern is not over-blocked', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [tierView()], PRIMARY_TOOLS_BACKUP_NOT);
    expect(errors).toEqual([]);
  });

  it('passes when every candidate supports tool calling', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [tierView()], BOTH_FULL);
    expect(errors).toEqual([]);
  });

  it('checks an llm step that was saved without a model source, which runs on the tier by default (svc-110-01)', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph({ modelSource: undefined, tier: undefined }), [tierView()], BOTH_NO_TOOLS);
    expect(errors).toMatchObject([{ vertexId: 'llm-1', tierKey: TierKeyENUM.FOCUS, missing: ['tools'] }]);
  });

  it('a BYO llm node is never checked, regardless of candidate capability', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'BYO', provider: 'anthropic', model: 'claude' });
    const agent = node('agent-1', 'kineticflux.agent');
    const toolNode = node('tool-1', 'kineticflux.current-date');
    const g = graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
    const errors = validateStaticTierNeeds(g, [tierView()], BOTH_NO_TOOLS);
    expect(errors).toEqual([]);
  });

  it('an Agent with no tools edge wired needs nothing — no error even against zero tool-capable candidates', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const agent = node('agent-1', 'kineticflux.agent');
    const g = graph([llm, agent], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm')]);
    const errors = validateStaticTierNeeds(g, [tierView()], BOTH_NO_TOOLS);
    expect(errors).toEqual([]);
  });

  it('blocks (mentions "structured output") for an llm-extract consumer with a schema when zero candidates support it', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const extract = node('extract-1', 'kineticflux.llm-extract', { schema: { type: 'object', properties: {} } });
    const g = graph([llm, extract], [edge('e1', 'llm-1', 'extract-1', 'llm', 'llm')]);
    const errors = validateStaticTierNeeds(g, [tierView()], BOTH_NO_STRUCTURED);
    expect(errors).toHaveLength(1);
    expect(errors[0].missing).toEqual(['structuredOutput']);
    expect(errors[0].message).toMatch(/structured output/i);
  });

  it('passes an llm-extract consumer when at least one candidate supports structured output', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const extract = node('extract-1', 'kineticflux.llm-extract', { schema: { type: 'object', properties: {} } });
    const g = graph([llm, extract], [edge('e1', 'llm-1', 'extract-1', 'llm', 'llm')]);
    const errors = validateStaticTierNeeds(g, [tierView()], PRIMARY_STRUCTURED_BACKUP_NOT);
    expect(errors).toEqual([]);
  });

  it('a candidate with no entry in capabilitiesByCandidate (unresolved) counts as not meeting the need', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [tierView()], new Map());
    expect(errors).toHaveLength(1);
    expect(errors[0].missing).toEqual(['tools']);
  });

  it('skips a KF_TIER vertex whose tier has no matching entry in tierViews (unpublished — deferred to the runtime backstop)', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [], new Map());
    expect(errors).toEqual([]);
  });

  it('honors an explicit versionPin — matches only the pinned version, not just the tierKey', () => {
    const g = llmAgentGraph({ versionPin: '2.0' });
    const errorsAgainstV1 = validateStaticTierNeeds(g, [tierView({ version: '1.0' })], BOTH_FULL);
    expect(errorsAgainstV1).toEqual([]); // no view for the pinned 2.0 → deferred, not blocked
    const errorsAgainstV2 = validateStaticTierNeeds(g, [tierView({ version: '2.0' })], BOTH_NO_TOOLS);
    expect(errorsAgainstV2).toHaveLength(1);
    expect(errorsAgainstV2[0].tierVersion).toBe('2.0');
  });

  it('treats an unset tier as the FOCUS default', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER' }); // no `tier` key
    const agent = node('agent-1', 'kineticflux.agent');
    const toolNode = node('tool-1', 'kineticflux.current-date');
    const g = graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
    const errors = validateStaticTierNeeds(g, [tierView({ tierKey: TierKeyENUM.FOCUS })], BOTH_NO_TOOLS);
    expect(errors).toHaveLength(1);
    expect(errors[0].tierKey).toBe(TierKeyENUM.FOCUS);
  });

  it('treats versionPin "latest" the same as unset (unpinned)', () => {
    const g = llmAgentGraph({ versionPin: 'latest' });
    const errors = validateStaticTierNeeds(g, [tierView({ version: '3.0' })], BOTH_NO_TOOLS);
    expect(errors).toHaveLength(1);
    expect(errors[0].tierVersion).toBe('3.0');
  });
});

describe('candidateMeetsStaticNeeds', () => {
  it('is true when no needs are requested, regardless of capability', () => {
    expect(candidateMeetsStaticNeeds(CAP_NO_TOOLS, { tools: false, structuredOutput: false, vision: false })).toBe(true);
  });
  it('is false when a need is requested and the candidate does not support it', () => {
    expect(candidateMeetsStaticNeeds(CAP_NO_TOOLS, { tools: true, structuredOutput: false, vision: false })).toBe(false);
    expect(candidateMeetsStaticNeeds(CAP_NO_STRUCTURED, { tools: false, structuredOutput: true, vision: false })).toBe(false);
    expect(candidateMeetsStaticNeeds({ ...CAP_FULL, supportsVision: false }, { tools: false, structuredOutput: false, vision: true })).toBe(false);
  });
  it('is true when the candidate supports every requested need', () => {
    expect(candidateMeetsStaticNeeds(CAP_FULL, { tools: true, structuredOutput: true, vision: true })).toBe(true);
  });
  it("ignores maxContextTokens — context is statically unknowable, not this gate's concern", () => {
    const cap = { ...CAP_FULL, maxContextTokens: 0 };
    expect(candidateMeetsStaticNeeds(cap, { tools: false, structuredOutput: false, vision: false })).toBe(true);
  });
});

describe('StaticNeedValidationService.validateForPublish', () => {
  it('fetches the tier view once and every distinct candidate capability once, then delegates to validateStaticTierNeeds', async () => {
    const resolveTierRouting = jest.fn().mockResolvedValue(tierView());
    const resolveModelCapabilities = jest.fn().mockImplementation((provider: string) => Promise.resolve(provider === 'anthropic' ? CAP_FULL : CAP_NO_TOOLS));
    const svc = new StaticNeedValidationService({ resolveTierRouting, resolveModelCapabilities } as never);

    const errors = await svc.validateForPublish(llmAgentGraph());

    expect(resolveTierRouting).toHaveBeenCalledTimes(1);
    expect(resolveTierRouting).toHaveBeenCalledWith('FOCUS', undefined);
    expect(resolveModelCapabilities).toHaveBeenCalledTimes(2);
    expect(resolveModelCapabilities).toHaveBeenCalledWith('anthropic', 'sonnet');
    expect(resolveModelCapabilities).toHaveBeenCalledWith('openai', 'gpt5');
    // anthropic (primary) supports tools -> at least one candidate meets the need -> no error
    expect(errors).toEqual([]);
  });

  it('blocks when the fetched capabilities show zero viable candidates', async () => {
    const resolveTierRouting = jest.fn().mockResolvedValue(tierView());
    const resolveModelCapabilities = jest.fn().mockResolvedValue(CAP_NO_TOOLS);
    const svc = new StaticNeedValidationService({ resolveTierRouting, resolveModelCapabilities } as never);

    const errors = await svc.validateForPublish(llmAgentGraph());

    expect(errors).toHaveLength(1);
    expect(errors[0].missing).toEqual(['tools']);
  });

  it('short-circuits with no token-svc calls when the graph has no KF_TIER llm vertex', async () => {
    const resolveTierRouting = jest.fn();
    const resolveModelCapabilities = jest.fn();
    const svc = new StaticNeedValidationService({ resolveTierRouting, resolveModelCapabilities } as never);
    const g = graph([node('llm-1', 'kineticflux.llm', { modelSource: 'BYO' })], []);
    const errors = await svc.validateForPublish(g);
    expect(resolveTierRouting).not.toHaveBeenCalled();
    expect(resolveModelCapabilities).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it('skips a tier that resolves to null (not published) without throwing, and never fetches capabilities for it', async () => {
    const resolveModelCapabilities = jest.fn();
    const svc = new StaticNeedValidationService({ resolveTierRouting: jest.fn().mockResolvedValue(null), resolveModelCapabilities } as never);
    const errors = await svc.validateForPublish(llmAgentGraph());
    expect(errors).toEqual([]);
    expect(resolveModelCapabilities).not.toHaveBeenCalled();
  });

  // roulette 1-1b (root cause) — `data.tier` is free-form persisted vertex data.
  // A crafted non-enum tier (e.g. a `../`-bearing path-traversal string) must be
  // rejected at extraction, never cast to TierKeyENUM and forwarded to
  // token-svc's path-interpolating resolveTierRouting.
  it('does NOT forward a malformed (non-TierKeyENUM) tier to token-svc — it is skipped at extraction', async () => {
    const resolveTierRouting = jest.fn().mockResolvedValue(null);
    const resolveModelCapabilities = jest.fn();
    const svc = new StaticNeedValidationService({ resolveTierRouting, resolveModelCapabilities } as never);

    const errors = await svc.validateForPublish(llmAgentGraph({ tier: '../admin/credit/peg' }));

    expect(errors).toEqual([]);
    expect(resolveTierRouting).not.toHaveBeenCalled();
    expect(resolveModelCapabilities).not.toHaveBeenCalled();
  });

  it('still forwards a valid non-default tier (DEEP) — the enum-membership guard does not over-block', async () => {
    const resolveTierRouting = jest.fn().mockResolvedValue(null);
    const svc = new StaticNeedValidationService({ resolveTierRouting, resolveModelCapabilities: jest.fn() } as never);

    await svc.validateForPublish(llmAgentGraph({ tier: 'DEEP' }));

    expect(resolveTierRouting).toHaveBeenCalledWith('DEEP', undefined);
  });
});
