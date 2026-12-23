import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { McpServerToolsetService } from './mcpServerToolset.service.js';

// --- fixture builders -------------------------------------------------

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: 'flow-default',
    organizationId: 'org1',
    name: 'Untitled Flow',
    description: null,
    publishedVersionId: null,
    isActive: true,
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

function makeReservation(overrides: Partial<McpServerToolName> = {}): McpServerToolName {
  return {
    mcpServerToolNameId: 'reservation-default',
    mcpServerId: 'server-default',
    flowId: 'flow-default',
    toolName: 'reserved_default',
    ...overrides,
  } as McpServerToolName;
}

describe('McpServerToolsetService', () => {
  const mockAssignRead = { find: jest.fn() };
  const mockFlowRead = { find: jest.fn() };
  const mockVersionRead = { find: jest.fn() };
  const mockToolNameRead = { find: jest.fn() };
  // `persistReservations` builds an insert().values().orIgnore().execute() chain.
  const insertExecute = jest.fn();
  interface ReservationRow {
    mcpServerId: string;
    flowId: string;
    toolName: string;
  }
  const insertValues = jest.fn<{ orIgnore: () => { execute: () => Promise<unknown> } }, [ReservationRow[]]>();
  const mockToolNameWrite = { createQueryBuilder: jest.fn() };

  /** The rows `resolveToolset` froze as reservations on the last call. */
  function reservedRows(): ReservationRow[] {
    const last = insertValues.mock.calls.at(-1);
    return last ? last[0] : [];
  }

  let service: McpServerToolsetService;

  beforeEach(async () => {
    jest.clearAllMocks();
    insertExecute.mockResolvedValue({ raw: [] });
    insertValues.mockReturnValue({ orIgnore: () => ({ execute: insertExecute }) });
    mockToolNameWrite.createQueryBuilder.mockReturnValue({ insert: () => ({ into: () => ({ values: insertValues }) }) });
    // Default: no pairing has a frozen name yet. Tests that exercise stickiness
    // override this with explicit reservation rows.
    mockToolNameRead.find.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [
        McpServerToolsetService,
        { provide: getRepositoryToken(McpServerFlow, 'read'), useValue: mockAssignRead },
        { provide: getRepositoryToken(McpServerToolName, 'read'), useValue: mockToolNameRead },
        { provide: getRepositoryToken(McpServerToolName), useValue: mockToolNameWrite },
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

  it("a PERSISTED override outranks another flow's freshly-derived slug, which is suffixed instead", async () => {
    const server = makeServer({ mcpServerId: 's-override-collision', mode: McpServerModeENUM.ALL_EXCEPT });
    // flow-x1 sorts first and has no override; its default slug would be 'zeta'.
    const flowDefault = makeFlow({ flowId: 'flow-x1', name: 'Zeta', publishedVersionId: 'v-x1' });
    // flow-x2 sorts second and carries an explicit override that collides with it.
    const flowOverride = makeFlow({ flowId: 'flow-x2', name: 'Totally Different Name', publishedVersionId: 'v-x2' });
    wireFlowRead([flowDefault, flowOverride]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-x1', flowId: flowDefault.flowId }), makeVersion({ flowVersionId: 'v-x2', flowId: flowOverride.flowId })]);
    mockAssignRead.find.mockResolvedValue([makeAssignment({ mcpServerId: server.mcpServerId, flowId: flowOverride.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true, toolName: 'zeta' })]);

    const tools = await service.resolveToolset(server);

    // Name stability (FLOWIO-TYPES-FU c) inverted the old positional outcome, and
    // deliberately: a PERSISTED name — override or reservation — is one a client may
    // already have saved, so it claims before any name derived on the fly. assignFlow
    // still refuses a NEW override that collides with an existing tool name, so the
    // only way to reach this state is an override that predates the other flow.
    expect(tools.find((t) => t.flowId === flowOverride.flowId)?.toolName).toBe('zeta');
    expect(tools.find((t) => t.flowId === flowDefault.flowId)?.toolName).toBe('zeta_2');
  });

  // ---- reserved companion tool names (finding #5) --------------------------
  //
  // McpServerRuntimeController routes kf_get_run_result / kf_list_flows /
  // kf_list_runs to the companion handlers BEFORE any flow-tool lookup
  // (mcpServerRuntime.controller.ts `callTool`). If `resolveToolset` ever
  // emitted one of those names for a flow tool, `tools/list` would advertise
  // a duplicate name (MCP protocol violation) AND the flow tool would be
  // permanently unreachable — every `tools/call` for that name would always
  // route to the companion handler instead.

  it.each([
    ['KF Get Run Result', MCP_GET_RUN_RESULT_TOOL],
    ['KF List Flows', MCP_LIST_FLOWS_TOOL],
    ['KF List Runs', MCP_LIST_RUNS_TOOL],
  ])('a flow named %p (derives to a reserved companion name) is suffixed, never shadows %s', async (flowName, reserved) => {
    const server = makeServer({ mcpServerId: 's-reserved', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-reserved', name: flowName, publishedVersionId: 'v-r' });
    wireFlowRead([flow]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-r', flowId: flow.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    expect(tools[0].toolName).not.toBe(reserved);
    expect(tools[0].toolName).toBe(`${reserved}_2`);
  });

  it('an explicit override equal to a reserved companion name is ALSO suffixed by the dedup (defense in depth — assignFlow is the primary gate)', async () => {
    const server = makeServer({ mcpServerId: 's-reserved-override', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-ov-reserved', name: 'Totally Unrelated Name', publishedVersionId: 'v-ovr' });
    wireFlowRead([flow]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-ovr', flowId: flow.flowId })]);
    mockAssignRead.find.mockResolvedValue([makeAssignment({ mcpServerId: server.mcpServerId, flowId: flow.flowId, kind: McpServerFlowKindENUM.INCLUDE, enabled: true, toolName: MCP_LIST_RUNS_TOOL })]);

    const tools = await service.resolveToolset(server);

    expect(tools[0].toolName).not.toBe(MCP_LIST_RUNS_TOOL);
    expect(tools[0].toolName).toBe(`${MCP_LIST_RUNS_TOOL}_2`);
  });

  // ---- schema derivation truthfulness + skip-on-failure (FLOWIO-TYPES) ----

  it('a lowercase \'string\'-typed field produces a truthful {type: "string"} schema (not an unconstrained "anything" schema)', async () => {
    const server = makeServer({ mcpServerId: 's-lowercase-type', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-lc', name: 'Lowercase Type Flow', publishedVersionId: 'v-lc' });
    wireFlowRead([flow]);
    wireVersionRead([
      makeVersion({
        flowVersionId: 'v-lc',
        flowId: flow.flowId,
        // 'string' (lowercase) rather than the FlowIoTypeENUM.STRING member — exercises
        // normalizeFlowIoType's case-insensitive alias table (FLOWIO-TYPES).
        flowInterface: { inputs: [{ name: 'associateOid', type: 'string' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'h', callable: true },
      }),
    ]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    expect(tools[0].inputSchema).toMatchObject({ type: 'object', properties: { associateOid: { type: 'string' } } });
  });

  it('a tool whose interface cannot derive a schema is omitted (warn-logged), the healthy tool on the same server survives, and no throw escapes', async () => {
    const server = makeServer({ mcpServerId: 's-broken-interface', mode: McpServerModeENUM.ALL_EXCEPT });
    const brokenFlow = makeFlow({ flowId: 'flow-broken', name: 'Broken Flow', publishedVersionId: 'v-broken' });
    const healthyFlow = makeFlow({ flowId: 'flow-healthy', name: 'Healthy Flow', publishedVersionId: 'v-healthy' });
    wireFlowRead([brokenFlow, healthyFlow]);
    wireVersionRead([
      makeVersion({
        flowVersionId: 'v-broken',
        flowId: brokenFlow.flowId,
        // 'banana' is not a known type or alias -> normalizeFlowIoType throws.
        flowInterface: { inputs: [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'h', callable: true },
      }),
      makeVersion({ flowVersionId: 'v-healthy', flowId: healthyFlow.flowId }),
    ]);
    mockAssignRead.find.mockResolvedValue([]);

    const loggerWarnSpy = jest.spyOn(service['logger'] as { warn: (msg: string, meta?: unknown) => void }, 'warn').mockImplementation(() => undefined);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    expect(tools[0].flowId).toBe(healthyFlow.flowId);
    expect(tools.find((t) => t.flowId === brokenFlow.flowId)).toBeUndefined();
    // Structured meta, not a string-interpolated message (FLOWIO-TYPES-FU f):
    // the org/flow/reason fields are what an alert queries on, and `detail` is
    // what tells the admin which field to fix.
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        organizationId: server.organizationId,
        mcpServerId: server.mcpServerId,
        flowId: brokenFlow.flowId,
        reason: 'SCHEMA_UNDERIVABLE',
        detail: expect.stringContaining('bogus') as unknown,
      }),
    );

    loggerWarnSpy.mockRestore();
  });

  it('the skipped tool does not consume its name slug — a healthy flow with the colliding name keeps the unsuffixed name', async () => {
    const server = makeServer({ mcpServerId: 's-skip-no-slug-consume', mode: McpServerModeENUM.ALL_EXCEPT });
    // Both flows derive the SAME default slug ('shared_name'). flow-broken1 sorts first
    // (asc flowId) but fails to derive a schema; if the skip consumed the slug anyway,
    // flow-healthy2 would be forced to 'shared_name_2'. It must instead get the bare name.
    const brokenFlow = makeFlow({ flowId: 'flow-broken1', name: 'Shared Name', publishedVersionId: 'v-broken1' });
    const healthyFlow = makeFlow({ flowId: 'flow-healthy2', name: 'Shared Name', publishedVersionId: 'v-healthy2' });
    wireFlowRead([brokenFlow, healthyFlow]);
    wireVersionRead([
      makeVersion({
        flowVersionId: 'v-broken1',
        flowId: brokenFlow.flowId,
        flowInterface: { inputs: [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'h', callable: true },
      }),
      makeVersion({ flowVersionId: 'v-healthy2', flowId: healthyFlow.flowId }),
    ]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    expect(tools[0].flowId).toBe(healthyFlow.flowId);
    expect(tools[0].toolName).toBe('shared_name');
  });

  // ---- truthful optionality (Q3, FLOWIO-TYPES-FU) -------------------------
  //
  // flowIoFieldToZod wraps a defaulted field in `.prefault()`, not `.optional()`
  // — the field is always PRESENT in the parsed (output) shape because the
  // default fills it in. `z.toJSONSchema` defaults to `io: 'output'`, which
  // reflects that post-parse view and (wrongly, for a tool-input schema) marks
  // the field `required`. The derived schema here describes what a CALLER must
  // supply — the input side — so a defaulted field must be optional and its
  // default value advertised for MCP clients / LLMs to see the real contract.

  it('a defaulted field is excluded from `required` and its default value is advertised on the property', async () => {
    const server = makeServer({ mcpServerId: 's-defaulted', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-defaulted', name: 'Defaulted Flow', publishedVersionId: 'v-defaulted' });
    wireFlowRead([flow]);
    wireVersionRead([
      makeVersion({
        flowVersionId: 'v-defaulted',
        flowId: flow.flowId,
        flowInterface: {
          inputs: [
            { name: 'id', type: FlowIoTypeENUM.STRING, required: true },
            { name: 'mode', type: FlowIoTypeENUM.STRING, required: false, default: 'auto' },
          ],
          outputs: [],
          hash: 'h',
          callable: true,
        },
      }),
    ]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    const { inputSchema } = tools[0];
    expect(inputSchema.required).toEqual(['id']);
    expect((inputSchema.properties as Record<string, unknown>).mode).toMatchObject({ type: 'string', default: 'auto' });
    expect((inputSchema.properties as Record<string, unknown>).id).toMatchObject({ type: 'string' });
  });

  it('a truly-required field (no default) stays in `required` alongside a defaulted sibling', async () => {
    const server = makeServer({ mcpServerId: 's-required-sibling', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-required-sibling', name: 'Required Sibling Flow', publishedVersionId: 'v-rs' });
    wireFlowRead([flow]);
    wireVersionRead([
      makeVersion({
        flowVersionId: 'v-rs',
        flowId: flow.flowId,
        flowInterface: {
          inputs: [
            { name: 'accountId', type: FlowIoTypeENUM.STRING, required: true },
            { name: 'limit', type: FlowIoTypeENUM.NUMBER, required: false, default: 10 },
            { name: 'note', type: FlowIoTypeENUM.STRING, required: false },
          ],
          outputs: [],
          hash: 'h',
          callable: true,
        },
      }),
    ]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    const { inputSchema } = tools[0];
    // Only the truly-required field is in `required`; the defaulted field is
    // optional WITH its default advertised, and the plain-optional (no
    // default) field is optional with no `default` key.
    expect(inputSchema.required).toEqual(['accountId']);
    expect((inputSchema.properties as Record<string, unknown>).limit).toMatchObject({ type: 'number', default: 10 });
    expect((inputSchema.properties as Record<string, unknown>).note).not.toHaveProperty('default');
  });

  it('two flows that both derive to the same reserved name get distinct sequential suffixes, ordered by flowId', async () => {
    const server = makeServer({ mcpServerId: 's-reserved-multi', mode: McpServerModeENUM.ALL_EXCEPT });
    const flowA = makeFlow({ flowId: 'flow-a1', name: 'KF List Runs', publishedVersionId: 'v-a1' });
    const flowB = makeFlow({ flowId: 'flow-a2', name: 'Kf List Runs', publishedVersionId: 'v-a2' }); // different case, same slug
    // Scrambled input order — proves the flowId sort (not incidental return order) drives naming.
    wireFlowRead([flowB, flowA]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-a1', flowId: flowA.flowId }), makeVersion({ flowVersionId: 'v-a2', flowId: flowB.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools.find((t) => t.flowId === flowA.flowId)?.toolName).toBe('kf_list_runs_2');
    expect(tools.find((t) => t.flowId === flowB.flowId)?.toolName).toBe('kf_list_runs_3');
  });
  // ---- sticky tool names (FLOWIO-TYPES-FU c) -------------------------------
  //
  // Suffixes used to be handed out positionally over whatever set happened to be
  // eligible, so one flow entering or leaving could renumber the others out from
  // under MCP clients that had saved their names. Every name a client can see is
  // now frozen in mcp_server_tool_names on first assignment.

  it('freezes each newly-assigned name as a reservation', async () => {
    const server = makeServer({ mcpServerId: 's-freeze', mode: McpServerModeENUM.ALL_EXCEPT });
    const flowA = makeFlow({ flowId: 'flow-aaa', name: 'Get Worker', publishedVersionId: 'v-a' });
    const flowB = makeFlow({ flowId: 'flow-bbb', name: 'Get Worker', publishedVersionId: 'v-b' });
    wireFlowRead([flowA, flowB]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-a', flowId: flowA.flowId }), makeVersion({ flowVersionId: 'v-b', flowId: flowB.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools.map((t) => t.toolName)).toEqual(['get_worker', 'get_worker_2']);
    expect(reservedRows()).toEqual([
      { mcpServerId: server.mcpServerId, flowId: flowA.flowId, toolName: 'get_worker' },
      { mcpServerId: server.mcpServerId, flowId: flowB.flowId, toolName: 'get_worker_2' },
    ]);
  });

  it('a flow re-entering the toolset does NOT renumber the flows already in it', async () => {
    // The regression this whole feature exists for. flow-aaa sorts FIRST, so under
    // positional assignment its return would take the bare `get_worker` and shove
    // flow-bbb — which clients have been calling as `get_worker` — to `get_worker_2`.
    const server = makeServer({ mcpServerId: 's-reenter', mode: McpServerModeENUM.ALL_EXCEPT });
    const returning = makeFlow({ flowId: 'flow-aaa', name: 'Get Worker', publishedVersionId: 'v-a' });
    const incumbent = makeFlow({ flowId: 'flow-bbb', name: 'Get Worker', publishedVersionId: 'v-b' });
    wireFlowRead([returning, incumbent]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-a', flowId: returning.flowId }), makeVersion({ flowVersionId: 'v-b', flowId: incumbent.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);
    // The incumbent froze `get_worker` while the other flow was broken/unpublished.
    mockToolNameRead.find.mockResolvedValue([makeReservation({ mcpServerId: server.mcpServerId, flowId: incumbent.flowId, toolName: 'get_worker' })]);

    const tools = await service.resolveToolset(server);

    expect(tools.find((t) => t.flowId === incumbent.flowId)?.toolName).toBe('get_worker');
    expect(tools.find((t) => t.flowId === returning.flowId)?.toolName).toBe('get_worker_2');
    // Only the returning flow needed a new reservation.
    expect(reservedRows()).toEqual([{ mcpServerId: server.mcpServerId, flowId: returning.flowId, toolName: 'get_worker_2' }]);
  });

  it('a reservation held by a currently-INELIGIBLE flow still blocks its name', async () => {
    // Releasing it would let the newcomer take `get_worker` and force the broken
    // flow onto a different name when it is fixed — the same reshuffle, deferred.
    const server = makeServer({ mcpServerId: 's-holds', mode: McpServerModeENUM.ALL_EXCEPT });
    const broken = makeFlow({ flowId: 'flow-aaa', name: 'Get Worker', publishedVersionId: null });
    const newcomer = makeFlow({ flowId: 'flow-bbb', name: 'Get Worker', publishedVersionId: 'v-b' });
    wireFlowRead([broken, newcomer]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-b', flowId: newcomer.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);
    mockToolNameRead.find.mockResolvedValue([makeReservation({ mcpServerId: server.mcpServerId, flowId: broken.flowId, toolName: 'get_worker' })]);

    const tools = await service.resolveToolset(server);

    expect(tools).toHaveLength(1);
    expect(tools[0].toolName).toBe('get_worker_2');
    // The list of runs names it (svc-989-01).
    expect((await service.reservedNames(server)).get(broken.flowId)).toBe('get_worker');
  });

  it('reuses an existing reservation instead of writing it again', async () => {
    const server = makeServer({ mcpServerId: 's-noop-write', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-steady', name: 'Steady Flow', publishedVersionId: 'v-s' });
    wireFlowRead([flow]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-s', flowId: flow.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);
    mockToolNameRead.find.mockResolvedValue([makeReservation({ mcpServerId: server.mcpServerId, flowId: flow.flowId, toolName: 'steady_flow' })]);

    const tools = await service.resolveToolset(server);

    expect(tools[0].toolName).toBe('steady_flow');
    expect(mockToolNameWrite.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('a flow under an explicit override takes no reservation', async () => {
    const server = makeServer({ mcpServerId: 's-override-noreserve', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-ovr', name: 'Some Flow', publishedVersionId: 'v-o' });
    wireFlowRead([flow]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-o', flowId: flow.flowId })]);
    mockAssignRead.find.mockResolvedValue([makeAssignment({ mcpServerId: server.mcpServerId, flowId: flow.flowId, toolName: 'my_tool' })]);

    const tools = await service.resolveToolset(server);

    expect(tools[0].toolName).toBe('my_tool');
    expect(mockToolNameWrite.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('a failed reservation write still returns the toolset', async () => {
    // Best-effort by design: this runs on tools/list and tools/call, and a write
    // failure must not take the call down with it.
    const server = makeServer({ mcpServerId: 's-write-fails', mode: McpServerModeENUM.ALL_EXCEPT });
    const flow = makeFlow({ flowId: 'flow-wf', name: 'Write Fail Flow', publishedVersionId: 'v-wf' });
    wireFlowRead([flow]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-wf', flowId: flow.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);
    insertExecute.mockRejectedValue(new Error('deadlock detected'));
    const warnSpy = jest.spyOn(service['logger'] as { warn: (msg: string, meta?: unknown) => void }, 'warn').mockImplementation(() => undefined);

    const tools = await service.resolveToolset(server);

    expect(tools.map((t) => t.toolName)).toEqual(['write_fail_flow']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('reservation failed'), expect.objectContaining({ mcpServerId: server.mcpServerId }));
    warnSpy.mockRestore();
  });

  it('clamps a long derived name so the de-dup suffix still fits varchar(64)', async () => {
    const server = makeServer({ mcpServerId: 's-long', mode: McpServerModeENUM.ALL_EXCEPT });
    const longName = 'A'.repeat(80);
    const flowA = makeFlow({ flowId: 'flow-l1', name: longName, publishedVersionId: 'v-l1' });
    const flowB = makeFlow({ flowId: 'flow-l2', name: longName, publishedVersionId: 'v-l2' });
    wireFlowRead([flowA, flowB]);
    wireVersionRead([makeVersion({ flowVersionId: 'v-l1', flowId: flowA.flowId }), makeVersion({ flowVersionId: 'v-l2', flowId: flowB.flowId })]);
    mockAssignRead.find.mockResolvedValue([]);

    const tools = await service.resolveToolset(server);

    expect(tools[0].toolName).toHaveLength(64);
    expect(tools[1].toolName).toHaveLength(64);
    expect(tools[1].toolName.endsWith('_2')).toBe(true);
    expect(tools[0].toolName).not.toBe(tools[1].toolName);
  });
});
