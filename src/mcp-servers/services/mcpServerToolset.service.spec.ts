import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';
import { McpServerToolsetService } from './mcpServerToolset.service.js';

// --- fixture builders -------------------------------------------------

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: 'flow-default',
    organizationId: 'org1',
    name: 'Untitled Flow',
    description: null,
    publishedVersionId: null,
    ...overrides,
  } as Flow;
}

function makeVersion(overrides: Partial<FlowVersion> = {}): FlowVersion {
  return {
    flowVersionId: 'version-default',
    flowId: 'flow-default',
    organizationId: 'org1',
    flowInterface: { inputs: [], outputs: [], hash: 'h', callable: true },
    ...overrides,
  } as FlowVersion;
}

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    mcpServerId: 'server-default',
    organizationId: 'org1',
    name: 'Server',
    slug: 'server',
    mode: McpServerModeENUM.ALL_EXCEPT,
    ...overrides,
  } as McpServer;
}

function makeAssignment(overrides: Partial<McpServerFlow> = {}): McpServerFlow {
  return {
    mcpServerFlowId: 'assign-default',
    mcpServerId: 'server-default',
    flowId: 'flow-default',
    kind: McpServerFlowKindENUM.INCLUDE,
    toolName: null,
    toolDescription: null,
    enabled: true,
    ...overrides,
  } as McpServerFlow;
}

// --- test suite ---------------------------------------------------------

describe('McpServerToolsetService', () => {
  const mockAssignRead = { find: jest.fn() };
  const mockFlowRead = { find: jest.fn() };
  const mockVersionRead = { find: jest.fn() };

  let service: McpServerToolsetService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        McpServerToolsetService,
        { provide: getRepositoryToken(McpServerFlow, 'read'), useValue: mockAssignRead },
        { provide: getRepositoryToken(Flow, 'read'), useValue: mockFlowRead },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: mockVersionRead },
      ],
    }).compile();
    service = module.get(McpServerToolsetService);
  });

  /** Mimics Postgres `find` for both the SELECTED (array-of-where) and ALL_EXCEPT (single-where) call shapes. */
  function wireFlowRead(allFlows: Flow[]) {
    mockFlowRead.find.mockImplementation(({ where }: { where: Record<string, unknown> | Record<string, unknown>[] }) => {
      if (Array.isArray(where)) {
        const ids = new Set(where.map((w) => w.flowId as string));
        return Promise.resolve(allFlows.filter((f) => ids.has(f.flowId) && f.organizationId === (where[0]?.organizationId as string)));
      }
      return Promise.resolve(allFlows.filter((f) => f.organizationId === (where.organizationId as string)));
    });
  }

  /**
   * Mimics the batched `versionRead.find({ where: { flowVersionId: In([...]) } })` call —
   * the service issues exactly ONE call per `resolveToolset` invocation (no N+1 findOne
   * per candidate flow). `In(...)` from real `typeorm` produces a `FindOperator` whose
   * `.value` getter exposes the id array, so we read through that rather than assuming
   * a plain array/object shape.
   */
  function wireVersionRead(allVersions: FlowVersion[]) {
    mockVersionRead.find.mockImplementation(({ where }: { where: { flowVersionId: { value: string[] } } }) => {
      const ids = new Set(where.flowVersionId.value);
      return Promise.resolve(allVersions.filter((v) => ids.has(v.flowVersionId)));
    });
  }

  it('ALL_EXCEPT: all published+callable minus EXCLUDE, deterministic dedup', async () => {
    const server = makeServer({ mcpServerId: 's-allexcept', mode: McpServerModeENUM.ALL_EXCEPT });
    const flowA = makeFlow({ flowId: 'flow-aaa', name: 'Get Worker', publishedVersionId: 'v-a' });
    const flowB = makeFlow({ flowId: 'flow-bbb', name: 'Get Worker', publishedVersionId: 'v-b' });
    const flowC = makeFlow({ flowId: 'flow-ccc', name: 'Get Worker', publishedVersionId: 'v-c' });
    const versionA = makeVersion({
      flowVersionId: 'v-a',
      flowId: flowA.flowId,
      flowInterface: { inputs: [{ name: 'associateOid', type: FlowIoTypeENUM.STRING, required: true }], outputs: [], hash: 'h', callable: true },
    });
    const versionB = makeVersion({ flowVersionId: 'v-b', flowId: flowB.flowId });
    const versionC = makeVersion({ flowVersionId: 'v-c', flowId: flowC.flowId });

    // Deliberately scrambled — B before A, C in the middle — so this test proves the
    // service's explicit `.sort()` by flowId drives naming order, not incidental
    // mock/DB row-return order. If the sort were ever removed, B (returned first)
    // would claim the bare `get_worker` name and this assertion would flip/fail.
    wireFlowRead([flowB, flowC, flowA]);
    wireVersionRead([versionA, versionB, versionC]);
    mockAssignRead.find.mockResolvedValue([makeAssignment({ mcpServerId: server.mcpServerId, flowId: flowC.flowId, kind: McpServerFlowKindENUM.EXCLUDE })]);

    const tools = await service.resolveToolset(server);

    expect(tools.map((t) => t.toolName)).toEqual(['get_worker', 'get_worker_2']);
    expect(tools.find((t) => t.flowId === flowC.flowId)).toBeUndefined();
    expect(tools[0].inputSchema).toMatchObject({ type: 'object', properties: { associateOid: { type: 'string' } } });
    expect(tools[0].flowId).toBe(flowA.flowId);
    expect(tools[0].publishedVersionId).toBe('v-a');
    expect(tools[1].flowId).toBe(flowB.flowId);
    // Kill the N+1: exactly one batched versionRead.find call regardless of candidate count.
    expect(mockVersionRead.find).toHaveBeenCalledTimes(1);
  });

  it('SELECTED: only enabled INCLUDE rows, override toolName wins', async () => {
    const server = makeServer({ mcpServerId: 's-selected', mode: McpServerModeENUM.SELECTED });
    const flow1 = makeFlow({ flowId: 'flow-1', name: 'Alpha Flow', publishedVersionId: 'v-1' });
    const flow2 = makeFlow({ flowId: 'flow-2', name: 'Disabled Flow', publishedVersionId: 'v-2' });
    const flow3 = makeFlow({ flowId: 'flow-3', name: 'Beta Flow', publishedVersionId: 'v-3' });
    wireFlowRead([flow1, flow2, flow3]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-1', flowId: flow1.flowId }), makeVersion({ flowVersionId: 'v-2', flowId: flow2.flowId }), makeVersion({ flowVersionId: 'v-3', flowId: flow3.flowId })]);
    mockAssignRead.find.mockResolvedValue([
      makeAssignment({ mcpServerId: server.mcpServerId, flowId: flow1.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true }),
      makeAssignment({ mcpServerId: server.mcpServerId, flowId: flow2.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: false }),
      makeAssignment({ mcpServerId: server.mcpServerId, flowId: flow3.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true, toolName: 'custom_tool', toolDescription: 'A custom description' }),
    ]);

    const tools = await service.resolveToolset(server);

    expect(tools.map((t) => t.toolName).sort()).toEqual(['alpha_flow', 'custom_tool']);
    expect(tools.find((t) => t.flowId === flow2.flowId)).toBeUndefined();
    const overridden = tools.find((t) => t.flowId === flow3.flowId);
    expect(overridden?.toolName).toBe('custom_tool');
    expect(overridden?.description).toBe('A custom description');
  });

  it('drops non-callable / unpublished / interface-less flows in both modes', async () => {
    // ALL_EXCEPT: unpublished, non-callable, AND a flow whose published version's
    // `flowInterface` is literally `null` (distinct from `callable: false` — e.g. a
    // version published before the FlowInputTrigger interface derivation existed)
    // are all dropped; only the callable one survives.
    const allExceptServer = makeServer({ mcpServerId: 's-drop-allexcept', mode: McpServerModeENUM.ALL_EXCEPT });
    const unpublished = makeFlow({ flowId: 'flow-unpub', name: 'Unpublished', publishedVersionId: null });
    const nonCallable = makeFlow({ flowId: 'flow-noncallable', name: 'Non Callable', publishedVersionId: 'v-nc' });
    const nullInterface = makeFlow({ flowId: 'flow-nullface', name: 'Null Interface', publishedVersionId: 'v-nullface' });
    const callable = makeFlow({ flowId: 'flow-callable', name: 'Callable', publishedVersionId: 'v-c' });
    wireFlowRead([unpublished, nonCallable, nullInterface, callable]);
    wireVersionRead([
      makeVersion({ flowVersionId: 'v-nc', flowId: nonCallable.flowId, flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false } }),
      makeVersion({ flowVersionId: 'v-nullface', flowId: nullInterface.flowId, flowInterface: null }),
      makeVersion({ flowVersionId: 'v-c', flowId: callable.flowId }),
    ]);
    mockAssignRead.find.mockResolvedValue([]);

    const allExceptTools = await service.resolveToolset(allExceptServer);
    expect(allExceptTools.map((t) => t.flowId)).toEqual([callable.flowId]);

    // SELECTED: an INCLUDE row pointing at an unpublished flow is dropped too.
    const selectedServer = makeServer({ mcpServerId: 's-drop-selected', mode: McpServerModeENUM.SELECTED });
    mockAssignRead.find.mockResolvedValue([
      makeAssignment({ mcpServerId: selectedServer.mcpServerId, flowId: unpublished.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true }),
      makeAssignment({ mcpServerId: selectedServer.mcpServerId, flowId: callable.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true }),
    ]);

    const selectedTools = await service.resolveToolset(selectedServer);
    expect(selectedTools.map((t) => t.flowId)).toEqual([callable.flowId]);
  });

  it("ALL_EXCEPT: INCLUDE-row override applies regardless of the row's `enabled` flag", async () => {
    // §15: on ALL_EXCEPT, INCLUDE rows are pure override carriers — eligibility is
    // governed only by "published + callable, minus EXCLUDE"; `enabled` on an INCLUDE
    // row must NOT gate whether the (already-eligible) flow appears.
    const server = makeServer({ mcpServerId: 's-allexcept-override', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-ov', name: 'Some Flow', publishedVersionId: 'v-ov' });
    wireFlowRead([flow]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-ov', flowId: flow.flowId })]);
    mockAssignRead.find.mockResolvedValue([
      makeAssignment({
        mcpServerId: server.mcpServerId,
        flowId: flow.flowId,
        kind: McpServerFlowKindENUM.INCLUDE,
        enabled: false, // deliberately disabled — must not matter in ALL_EXCEPT mode
        toolName: 'overridden_name',
        toolDescription: 'Overridden description',
      }),
    ]);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    expect(tools[0].toolName).toBe('overridden_name');
    expect(tools[0].description).toBe('Overridden description');
  });

  it('an explicit override that collides with an already-assigned default name gets suffixed', async () => {
    const server = makeServer({ mcpServerId: 's-override-collision', mode: McpServerModeENUM.ALL_EXCEPT });
    // flow-x1 sorts first and has no override, so it claims the default slug 'zeta'.
    const flowDefault = makeFlow({ flowId: 'flow-x1', name: 'Zeta', publishedVersionId: 'v-x1' });
    // flow-x2 sorts second and carries an explicit override that collides with flow-x1's default.
    const flowOverride = makeFlow({ flowId: 'flow-x2', name: 'Totally Different Name', publishedVersionId: 'v-x2' });
    wireFlowRead([flowDefault, flowOverride]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-x1', flowId: flowDefault.flowId }), makeVersion({ flowVersionId: 'v-x2', flowId: flowOverride.flowId })]);
    mockAssignRead.find.mockResolvedValue([makeAssignment({ mcpServerId: server.mcpServerId, flowId: flowOverride.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true, toolName: 'zeta' })]);

    const tools = await service.resolveToolset(server);

    expect(tools.find((t) => t.flowId === flowDefault.flowId)?.toolName).toBe('zeta');
    expect(tools.find((t) => t.flowId === flowOverride.flowId)?.toolName).toBe('zeta_2');
  });
});
