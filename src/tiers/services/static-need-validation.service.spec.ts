import { COMPONENT_NODE_TYPE, TierKeyENUM } from '@kineticflux/shared-dto';
import type { FlowEdge, FlowGraph, FlowNode } from '@kineticflux/shared-dto';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/index';
import { TierRouting } from '../entities/tier-routing.entity.js';
import { StaticNeedValidationService, candidateMeetsStaticNeeds } from './static-need-validation.service.js';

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

type Capabilities = [anthropic: ModelCapabilityDTO, openai: ModelCapabilityDTO];
function published(caps: Capabilities, overrides: Partial<TierRouting> = {}): TierRouting {
  const [anthropic, openai] = caps;
  return {
    tierKey: TierKeyENUM.FOCUS,
    version: '1.0',
    status: 'PUBLISHED',
    candidates: [
      { provider: 'anthropic', modelSlug: 'sonnet', capabilities: anthropic },
      { provider: 'openai', modelSlug: 'gpt5', capabilities: openai },
    ],
    capabilityFloor: FLOOR_NONE,
    ...overrides,
  } as TierRouting;
}

const BOTH_FULL: Capabilities = [CAP_FULL, CAP_FULL];
const BOTH_NO_TOOLS: Capabilities = [CAP_NO_TOOLS, CAP_NO_TOOLS];
const PRIMARY_TOOLS_BACKUP_NOT: Capabilities = [CAP_FULL, CAP_NO_TOOLS];
const BOTH_NO_STRUCTURED: Capabilities = [CAP_NO_STRUCTURED, CAP_NO_STRUCTURED];
const PRIMARY_STRUCTURED_BACKUP_NOT: Capabilities = [CAP_FULL, CAP_NO_STRUCTURED];

const find = jest.fn();
/** What svc says when the flow is published, with these tiers in the database, the latest first. */
function check(g: FlowGraph, routings: TierRouting[], providerAllowlist: string[] = []) {
  find.mockReset().mockImplementation((entity) => Promise.resolve(entity === TierRouting ? routings : []));
  const findOne = () => Promise.resolve({ providerAllowlist });
  return new StaticNeedValidationService().validateForPublish(g, 'org-1', { find, findOne } as never);
}
const missingOf = (errors: Awaited<ReturnType<typeof check>>) => errors.map((e) => (e.code === 'TIER_STATIC_CAPABILITY_MISS' ? e.missing : e.code));

const before = { ...process.env };
beforeEach(() => Object.assign(process.env, { KF_TIER_ANTHROPIC_KEY: 'a', KF_TIER_OPENAI_KEY: 'o' }));
afterEach(() => {
  process.env = { ...before };
});

// llm(KF_TIER, FOCUS) -> agent, with a tools edge wired in.
function llmAgentGraph(llmData: Record<string, unknown> = {}): FlowGraph {
  const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS', ...llmData });
  const agent = node('agent-1', 'kineticflux.agent');
  const toolNode = node('tool-1', 'kineticflux.current-date');
  return graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
}

describe('StaticNeedValidationService.validateForPublish', () => {
  it('blocks (mentions "tool calling") when an Agent has tools bound and ZERO published candidates support tool calling', async () => {
    const errors = await check(llmAgentGraph(), [published(BOTH_NO_TOOLS)]);
    expect(errors).toHaveLength(1);
    expect(errors[0].nodeId).toBe('llm-1');
    expect(missingOf(errors)[0]).toEqual(['tools']);
    expect(errors[0].message).toMatch(/tool calling/i);
  });

  it('passes when AT LEAST ONE candidate supports tool calling — the normal "capable primary + weaker backup" authoring pattern is not over-blocked', async () => {
    const errors = await check(llmAgentGraph(), [published(PRIMARY_TOOLS_BACKUP_NOT)]);
    expect(errors).toEqual([]);
  });

  it('passes when every candidate supports tool calling', async () => {
    const errors = await check(llmAgentGraph(), [published(BOTH_FULL)]);
    expect(errors).toEqual([]);
  });

  // `liveGraph` writes KF_TIER into a step that was saved while the tiers were the default.
  it('leaves a new step alone that says nothing: it runs on a connection of the organization', async () => {
    expect(await check(llmAgentGraph({ modelSource: undefined, tier: undefined }), [])).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('a BYO llm node is never checked, regardless of candidate capability', async () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'BYO', provider: 'anthropic', model: 'claude' });
    const agent = node('agent-1', 'kineticflux.agent');
    const toolNode = node('tool-1', 'kineticflux.current-date');
    const g = graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
    const errors = await check(g, [published(BOTH_NO_TOOLS)]);
    expect(errors).toEqual([]);
  });

  it('an Agent with no tools edge wired needs nothing — no error even against zero tool-capable candidates', async () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const agent = node('agent-1', 'kineticflux.agent');
    const g = graph([llm, agent], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm')]);
    const errors = await check(g, [published(BOTH_NO_TOOLS)]);
    expect(errors).toEqual([]);
  });

  it('blocks (mentions "structured output") for an llm-extract consumer with a schema when zero candidates support it', async () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const extract = node('extract-1', 'kineticflux.llm-extract', { schema: { type: 'object', properties: {} } });
    const g = graph([llm, extract], [edge('e1', 'llm-1', 'extract-1', 'llm', 'llm')]);
    const errors = await check(g, [published(BOTH_NO_STRUCTURED)]);
    expect(errors).toHaveLength(1);
    expect(missingOf(errors)[0]).toEqual(['structuredOutput']);
    expect(errors[0].message).toMatch(/structured output/i);
  });

  it('passes an llm-extract consumer when at least one candidate supports structured output', async () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER', tier: 'FOCUS' });
    const extract = node('extract-1', 'kineticflux.llm-extract', { schema: { type: 'object', properties: {} } });
    const g = graph([llm, extract], [edge('e1', 'llm-1', 'extract-1', 'llm', 'llm')]);
    const errors = await check(g, [published(PRIMARY_STRUCTURED_BACKUP_NOT)]);
    expect(errors).toEqual([]);
  });

  it('refuses a tier that is not published: every run would end at this step', async () => {
    const errors = await check(llmAgentGraph(), []);
    expect(errors).toEqual([{ code: 'TIER_NOT_AVAILABLE', nodeId: 'llm-1', tierKey: 'FOCUS', tierVersion: null, message: expect.stringContaining('FOCUS is not published') as string }]);
  });

  it('honors an explicit versionPin — matches only the pinned version, not just the tierKey', async () => {
    const g = llmAgentGraph({ versionPin: '2.0' });
    expect(await check(g, [published(BOTH_FULL)])).toMatchObject([{ code: 'TIER_NOT_AVAILABLE', tierVersion: '2.0' }]);
    expect(await check(g, [published(BOTH_FULL, { version: '3.0' }), published(BOTH_NO_TOOLS, { version: '2.0' })])).toMatchObject([{ code: 'TIER_STATIC_CAPABILITY_MISS', tierVersion: '2.0' }]);
  });

  it('counts only the models that can be used: with a key here, and of a provider that the organization allows', async () => {
    const tier = [published(PRIMARY_TOOLS_BACKUP_NOT)];
    expect(missingOf(await check(llmAgentGraph(), tier, ['openai']))).toEqual([['tools']]);
    delete process.env.KF_TIER_ANTHROPIC_KEY;
    expect(missingOf(await check(llmAgentGraph(), tier))).toEqual([['tools']]);
  });

  it('says why no model of a tier can be used, without naming a provider', async () => {
    const tier = [published(BOTH_FULL)];
    const [notAllowed] = await check(llmAgentGraph(), tier, ['aws-bedrock']);
    expect(notAllowed).toMatchObject({ code: 'TIER_NOT_AVAILABLE', message: expect.stringContaining('Tier policy') as string });
    delete process.env.KF_TIER_ANTHROPIC_KEY;
    delete process.env.KF_TIER_OPENAI_KEY;
    const [noKey] = await check(llmAgentGraph(), tier);
    expect(noKey).toMatchObject({ code: 'TIER_NOT_AVAILABLE', message: expect.stringContaining('no key') as string });
    expect(`${notAllowed.message}${noKey.message}`).not.toMatch(/anthropic|openai/i);
  });

  it('skips a tier that there is not: the check of the saved flow refuses it (roulette 1-1b)', async () => {
    expect(await check(llmAgentGraph({ tier: '../admin/credit/peg' }), [])).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('treats an unset tier as the FOCUS default', async () => {
    const llm = node('llm-1', 'kineticflux.llm', { modelSource: 'KF_TIER' }); // no `tier` key
    const agent = node('agent-1', 'kineticflux.agent');
    const toolNode = node('tool-1', 'kineticflux.current-date');
    const g = graph([llm, agent, toolNode], [edge('e1', 'llm-1', 'agent-1', 'llm', 'llm'), edge('e2', 'tool-1', 'agent-1', 'tool', 'tools')]);
    const errors = await check(g, [published(BOTH_NO_TOOLS, { tierKey: TierKeyENUM.FOCUS })]);
    expect(errors).toHaveLength(1);
    expect(errors[0].tierKey).toBe(TierKeyENUM.FOCUS);
  });

  it('treats versionPin "latest" the same as unset (unpinned)', async () => {
    const g = llmAgentGraph({ versionPin: 'latest' });
    const errors = await check(g, [published(BOTH_NO_TOOLS, { version: '3.0' })]);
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
