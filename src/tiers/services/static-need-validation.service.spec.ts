import { COMPONENT_NODE_TYPE, TierKeyENUM } from '@kineticflux/shared-dto';
import type { FlowEdge, FlowGraph, FlowNode } from '@kineticflux/shared-dto';
import type { TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import { StaticNeedValidationService, floorMeetsStaticNeeds, validateStaticTierNeeds } from './static-need-validation.service.js';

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
const FLOOR_TOOLS = { ...FLOOR_NONE, requiresToolCalling: true };
const FLOOR_STRUCTURED = { ...FLOOR_NONE, requiresStructuredOutput: true };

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

// llm(KF_TIER, FOCUS) -> agent, with a tools edge wired in.
function llmAgentGraph(llmData: Record<string, unknown> = {}): FlowGraph {
  const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS', ...llmData });
  const agent = node('agent-1', 'kineticflux.agent');
  const toolNode = node('tool-1', 'kineticflux.current-date');
  return graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
}

describe('validateStaticTierNeeds', () => {
  it('blocks (mentions "tool calling") when an Agent has tools bound and the pinned tier has no tool-capable candidate', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [tierView({ capabilityFloor: FLOOR_NONE })]);
    expect(errors).toHaveLength(1);
    expect(errors[0].vertexId).toBe('llm-1');
    expect(errors[0].missing).toEqual(['tools']);
    expect(errors[0].message).toMatch(/tool calling/i);
  });

  it("passes when the pinned tier-version's floor guarantees tool calling", () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), [tierView({ capabilityFloor: FLOOR_TOOLS })]);
    expect(errors).toEqual([]);
  });

  it('a BYO llm node is never checked, regardless of tier capability', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'BYO', provider: 'anthropic', model: 'claude' });
    const agent = node('agent-1', 'kineticflux.agent');
    const toolNode = node('tool-1', 'kineticflux.current-date');
    const g = graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
    const errors = validateStaticTierNeeds(g, [tierView({ capabilityFloor: FLOOR_NONE })]);
    expect(errors).toEqual([]);
  });

  it('an Agent with no tools edge wired needs nothing — no error even against a no-tools tier', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const agent = node('agent-1', 'kineticflux.agent');
    const g = graph([llm, agent], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm')]);
    const errors = validateStaticTierNeeds(g, [tierView({ capabilityFloor: FLOOR_NONE })]);
    expect(errors).toEqual([]);
  });

  it('blocks (mentions "structured output") for an llm-extract consumer with a schema against a floor that does not guarantee it', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const extract = node('extract-1', 'kineticflux.llm-extract', { schema: { type: 'object', properties: {} } });
    const g = graph([llm, extract], [edge('e1', 'llm-1', 'extract-1', 'llm', 'llm')]);
    const errors = validateStaticTierNeeds(g, [tierView({ capabilityFloor: FLOOR_NONE })]);
    expect(errors).toHaveLength(1);
    expect(errors[0].missing).toEqual(['structuredOutput']);
    expect(errors[0].message).toMatch(/structured output/i);
  });

  it('passes an llm-extract consumer when the floor guarantees structured output', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const extract = node('extract-1', 'kineticflux.llm-extract', { schema: { type: 'object', properties: {} } });
    const g = graph([llm, extract], [edge('e1', 'llm-1', 'extract-1', 'llm', 'llm')]);
    const errors = validateStaticTierNeeds(g, [tierView({ capabilityFloor: FLOOR_STRUCTURED })]);
    expect(errors).toEqual([]);
  });

  it('skips a KF_TIER vertex whose tier has no matching entry in tierViews (unpublished — deferred to the runtime backstop)', () => {
    const errors = validateStaticTierNeeds(llmAgentGraph(), []);
    expect(errors).toEqual([]);
  });

  it('honors an explicit versionPin — matches only the pinned version, not just the tierKey', () => {
    const g = llmAgentGraph({ versionPin: '2.0' });
    const errorsAgainstV1 = validateStaticTierNeeds(g, [tierView({ version: '1.0', capabilityFloor: FLOOR_TOOLS })]);
    expect(errorsAgainstV1).toEqual([]); // no view for the pinned 2.0 → deferred, not blocked
    const errorsAgainstV2 = validateStaticTierNeeds(g, [tierView({ version: '2.0', capabilityFloor: FLOOR_NONE })]);
    expect(errorsAgainstV2).toHaveLength(1);
    expect(errorsAgainstV2[0].tierVersion).toBe('2.0');
  });

  it('treats an unset tier as the FOCUS default', () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER' }); // no `tier` key
    const agent = node('agent-1', 'kineticflux.agent');
    const toolNode = node('tool-1', 'kineticflux.current-date');
    const g = graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
    const errors = validateStaticTierNeeds(g, [tierView({ tierKey: TierKeyENUM.FOCUS, capabilityFloor: FLOOR_NONE })]);
    expect(errors).toHaveLength(1);
    expect(errors[0].tierKey).toBe(TierKeyENUM.FOCUS);
  });

  it('treats versionPin "latest" the same as unset (unpinned)', () => {
    const g = llmAgentGraph({ versionPin: 'latest' });
    const errors = validateStaticTierNeeds(g, [tierView({ version: '3.0', capabilityFloor: FLOOR_NONE })]);
    expect(errors).toHaveLength(1);
    expect(errors[0].tierVersion).toBe('3.0');
  });
});

describe('floorMeetsStaticNeeds', () => {
  it('is true when no needs are requested, regardless of the floor', () => {
    expect(floorMeetsStaticNeeds(FLOOR_NONE, { tools: false, structuredOutput: false, vision: false })).toBe(true);
  });
  it('is false when a need is requested and the floor does not guarantee it', () => {
    expect(floorMeetsStaticNeeds(FLOOR_NONE, { tools: true, structuredOutput: false, vision: false })).toBe(false);
    expect(floorMeetsStaticNeeds(FLOOR_NONE, { tools: false, structuredOutput: true, vision: false })).toBe(false);
    expect(floorMeetsStaticNeeds(FLOOR_NONE, { tools: false, structuredOutput: false, vision: true })).toBe(false);
  });
  it('is true when the floor guarantees every requested need', () => {
    const floor = { ...FLOOR_NONE, requiresToolCalling: true, requiresStructuredOutput: true, requiresVision: true };
    expect(floorMeetsStaticNeeds(floor, { tools: true, structuredOutput: true, vision: true })).toBe(true);
  });
  it("ignores minContextTokens — context is statically unknowable, not this gate's concern", () => {
    const floor = { ...FLOOR_NONE, minContextTokens: 0 };
    expect(floorMeetsStaticNeeds(floor, { tools: false, structuredOutput: false, vision: false })).toBe(true);
  });
});

describe('StaticNeedValidationService.validateForPublish', () => {
  it('fetches the tier view for every distinct (tierKey, versionPin) pin exactly once and delegates to validateStaticTierNeeds', async () => {
    const resolveTierRouting = jest.fn().mockResolvedValue(tierView({ capabilityFloor: FLOOR_NONE }));
    const tokenSvc = { resolveTierRouting } as never;
    const svc = new StaticNeedValidationService(tokenSvc);

    const errors = await svc.validateForPublish(llmAgentGraph());

    expect(resolveTierRouting).toHaveBeenCalledTimes(1);
    expect(resolveTierRouting).toHaveBeenCalledWith('FOCUS', undefined);
    expect(errors).toHaveLength(1);
    expect(errors[0].missing).toEqual(['tools']);
  });

  it('short-circuits with no token-svc calls when the graph has no KF_TIER llm vertex', async () => {
    const resolveTierRouting = jest.fn();
    const svc = new StaticNeedValidationService({ resolveTierRouting } as never);
    const g = graph([node('llm-1', 'kineticflux.llm', { modelSource: 'BYO' })], []);
    const errors = await svc.validateForPublish(g);
    expect(resolveTierRouting).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it('skips a tier that resolves to null (not published) without throwing', async () => {
    const svc = new StaticNeedValidationService({ resolveTierRouting: jest.fn().mockResolvedValue(null) } as never);
    const errors = await svc.validateForPublish(llmAgentGraph());
    expect(errors).toEqual([]);
  });
});
