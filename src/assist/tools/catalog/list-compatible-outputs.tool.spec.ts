// SVC-BUG-198 (WS-G): list_compatible_outputs compared manifest discriminators
// (`o.type === targetInput.type`) instead of wire types, so it disagreed with
// add_edge's actual compatibility check (handle-compat.ts / handle-accepts.ts):
// every scalar input returned 0 outputs, every HANDLE input matched ALL HANDLE
// outputs regardless of `accepts`/`handleType`, and DATA-output `handleType`
// was ignored outright. This spec proves the fix against REALISTIC manifest
// shapes (mirroring runner/src/components/{llm,agent,http-request-tool} —
// LlmClient HANDLE output, Tool[]-accepting Agent HANDLE input, etc. — the
// exact scenario the finding was verified against on the real 726-component
// manifest) rather than the free-form fixture the old shallow test used,
// which would false-green because it never exercised a real InputTypeENUM
// value.
import { listCompatibleOutputsTool } from './list-compatible-outputs.tool.js';
import { validateHandleConnection, ManifestForHandleCheck } from '../mutation/handle-compat.js';
import { effectiveAcceptsForNonHandleInput, wireTypeSatisfies } from '../../../flows/services/handle-accepts.js';
import { AssistToolContext } from '../types.js';

// Realistic manifest fixtures — shapes mirror the real components confirmed
// in runner/src/components/{llm,agent,http-request-tool}.component.ts:
//  - kineticflux.llm: single HANDLE output 'llm', handleType 'LlmClient'.
//  - kineticflux.agent: HANDLE input 'llm' (accepts 'LlmClient'), HANDLE input
//    'tools' (accepts 'Tool[]'), STRING input 'input', DATA output 'response'
//    with NO handleType (defaults to 'json', per component.dto.ts DataOutputDTO).
//  - kineticflux.http_request_tool: HANDLE output 'tools', handleType 'Tool[]'.
//  - kineticflux.current_date: DATA output 'date', handleType 'string'.
//  - kineticflux.counter: DATA output 'count', handleType 'number'.
//  - kineticflux.file_source: DATA output 'file', handleType 'file' (a
//    runtime-handle-shaped wire type — NOT a JSON_SCALAR_TYPES member —
//    used to prove handleType on a DATA output is now respected).
//  - kineticflux.data_mapper: HANDLE input 'source', accepts 'json' (mirrors
//    the 'core.data-mapper' fixture in handle-compat.spec.ts).
const manifests: ManifestForHandleCheck[] = [
  { componentId: 'kineticflux.llm', inputs: [], outputs: [{ name: 'llm', type: 'HANDLE', handleType: 'LlmClient' }] },
  { componentId: 'kineticflux.http_request_tool', inputs: [], outputs: [{ name: 'tools', type: 'HANDLE', handleType: 'Tool[]' }] },
  {
    componentId: 'kineticflux.agent',
    inputs: [
      { name: 'llm', type: 'HANDLE', accepts: 'LlmClient' },
      { name: 'input', type: 'STRING' },
      { name: 'tools', type: 'HANDLE', accepts: 'Tool[]' },
    ],
    outputs: [{ name: 'response', type: 'DATA' }],
  },
  { componentId: 'kineticflux.current_date', inputs: [], outputs: [{ name: 'date', type: 'DATA', handleType: 'string' }] },
  { componentId: 'kineticflux.counter', inputs: [], outputs: [{ name: 'count', type: 'DATA', handleType: 'number' }] },
  { componentId: 'kineticflux.file_source', inputs: [], outputs: [{ name: 'file', type: 'DATA', handleType: 'file' }] },
  { componentId: 'kineticflux.data_mapper', inputs: [{ name: 'source', type: 'HANDLE', accepts: 'json' }], outputs: [] },
  //  - kineticflux.loop: STRING input 'endVertexId' with `noHandle: true` —
  //    mirrors the real loop/loop-end/connector-toolset/flow-return inputs the
  //    SVC-BUG-198 review-fix finding was reproduced against. `noHandle` must
  //    exclude the input from ANY compatible output regardless of its `type`.
  { componentId: 'kineticflux.loop', inputs: [{ name: 'endVertexId', type: 'STRING', noHandle: true }], outputs: [] },
];

function buildCtx(): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: { listManifests: () => manifests },
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

async function compatibleFor(componentId: string, inputName: string): Promise<Array<{ componentId: string; outputName: string; type: string }>> {
  const r = (await listCompatibleOutputsTool.handler({ componentId, inputName }, buildCtx())) as { compatibleOutputs: Array<{ componentId: string; outputName: string; type: string }> };
  return r.compatibleOutputs;
}

function includes(list: Array<{ componentId: string; outputName: string }>, componentId: string, outputName: string): boolean {
  return list.some((o) => o.componentId === componentId && o.outputName === outputName);
}

describe('list_compatible_outputs — SVC-BUG-198', () => {
  it('(b) a scalar STRING input now returns the outputs handle-accepts declares wirable (was 0 before the fix)', async () => {
    const result = await compatibleFor('kineticflux.agent', 'input');
    // string / json / number wire types are all wirable into a STRING input
    // per effectiveAcceptsForNonHandleInput(STRING) = ['string','json','number','boolean','RunError'].
    expect(includes(result, 'kineticflux.current_date', 'date')).toBe(true); // handleType 'string'
    expect(includes(result, 'kineticflux.counter', 'count')).toBe(true); // handleType 'number'
    expect(includes(result, 'kineticflux.agent', 'response')).toBe(true); // DATA, no handleType -> defaults 'json'
    // HANDLE outputs whose handleType is a runtime-handle shape (not a JSON
    // scalar, not literally 'string'/'number'/'boolean'/'json') must NOT leak
    // into a scalar input.
    expect(includes(result, 'kineticflux.llm', 'llm')).toBe(false); // 'LlmClient'
    expect(includes(result, 'kineticflux.http_request_tool', 'tools')).toBe(false); // 'Tool[]'
  });

  it('(c) a HANDLE input respects accepts<->handleType: LlmClient output is EXCLUDED from a Tool[]-accepting input, Tool[] output is INCLUDED', async () => {
    const result = await compatibleFor('kineticflux.agent', 'tools');
    expect(includes(result, 'kineticflux.http_request_tool', 'tools')).toBe(true); // Tool[] -> Tool[]
    expect(includes(result, 'kineticflux.llm', 'llm')).toBe(false); // LlmClient !-> Tool[] (the exact false-positive the bug produced)
  });

  it('(c) the reverse HANDLE pairing also respects accepts<->handleType: Tool[] output is EXCLUDED from an LlmClient-accepting input, LlmClient output is INCLUDED', async () => {
    const result = await compatibleFor('kineticflux.agent', 'llm');
    expect(includes(result, 'kineticflux.llm', 'llm')).toBe(true); // LlmClient -> LlmClient
    expect(includes(result, 'kineticflux.http_request_tool', 'tools')).toBe(false); // Tool[] !-> LlmClient
  });

  it('(d) handleType on a DATA output is respected: a "file"-shaped DATA output is excluded from a json-accepting HANDLE input, a "string"-shaped one is included (scalar⊂json)', async () => {
    const result = await compatibleFor('kineticflux.data_mapper', 'source');
    expect(includes(result, 'kineticflux.file_source', 'file')).toBe(false); // 'file' is not a JSON_SCALAR_TYPES member and not literally 'json'
    expect(includes(result, 'kineticflux.current_date', 'date')).toBe(true); // 'string' ⊂ json (JSON_SCALAR_TYPES rule in wireTypeSatisfies)
    expect(includes(result, 'kineticflux.agent', 'response')).toBe(true); // DATA w/ no handleType defaults 'json'
  });

  it('(a) the dead \'any\' branch is gone: an unknown target input type still resolves via the real table, never via a blanket "any" match', async () => {
    // Sanity: a HANDLE input with NO declared accepts is a non-wirable edge target
    // (effective accepts === []), so nothing should match it — proving there is no
    // remaining `|| targetInput.type === 'any'` escape hatch.
    const manifestsWithBareHandle: ManifestForHandleCheck[] = [...manifests, { componentId: 'kineticflux.bare_handle', inputs: [{ name: 'in', type: 'HANDLE' }], outputs: [] }];
    const ctx = buildCtx();
    (ctx.services.components as { listManifests: () => ManifestForHandleCheck[] }).listManifests = () => manifestsWithBareHandle;
    const r = (await listCompatibleOutputsTool.handler({ componentId: 'kineticflux.bare_handle', inputName: 'in' }, ctx)) as { compatibleOutputs: unknown[] };
    expect(r.compatibleOutputs).toEqual([]);
  });

  it('(e) SVC-BUG-198 review-fix: a noHandle:true input (e.g. loop.endVertexId, STRING) returns ZERO compatible outputs — noHandle excludes the input BEFORE the type table is consulted, mirroring handle-compat.ts:71-77 (validateHandleConnection, the function add_edge actually calls). Without the guard, string/number/DATA outputs would false-positive-match via effectiveAcceptsForNonHandleInput(STRING).', async () => {
    const result = await compatibleFor('kineticflux.loop', 'endVertexId');
    expect(result).toEqual([]);
  });
});

// Parity: for every (source output, target input) pair below, the tool's
// include/exclude decision MUST agree with what add_edge would accept/reject
// for the identical pair — verified by calling validateHandleConnection
// (the exact function add_edge/generate_flow call) directly against the SAME
// manifest fixtures. This guards against the two call sites drifting again in
// the future the way the discriminator-comparison bug drifted from
// handle-accepts.ts in the first place.
describe('list_compatible_outputs — parity with add_edge (validateHandleConnection)', () => {
  const pairs: ReadonlyArray<{ source: string; sourceOutput: string; target: string; targetInput: string }> = [
    { source: 'kineticflux.llm', sourceOutput: 'llm', target: 'kineticflux.agent', targetInput: 'llm' }, // compatible
    { source: 'kineticflux.llm', sourceOutput: 'llm', target: 'kineticflux.agent', targetInput: 'tools' }, // incompatible (LlmClient !-> Tool[])
    { source: 'kineticflux.http_request_tool', sourceOutput: 'tools', target: 'kineticflux.agent', targetInput: 'tools' }, // compatible
    { source: 'kineticflux.http_request_tool', sourceOutput: 'tools', target: 'kineticflux.agent', targetInput: 'llm' }, // incompatible (Tool[] !-> LlmClient)
    { source: 'kineticflux.current_date', sourceOutput: 'date', target: 'kineticflux.agent', targetInput: 'input' }, // compatible (string -> STRING)
    { source: 'kineticflux.counter', sourceOutput: 'count', target: 'kineticflux.agent', targetInput: 'input' }, // compatible (number -> STRING)
    { source: 'kineticflux.file_source', sourceOutput: 'file', target: 'kineticflux.data_mapper', targetInput: 'source' }, // incompatible (file !-> json-only HANDLE)
    { source: 'kineticflux.current_date', sourceOutput: 'date', target: 'kineticflux.data_mapper', targetInput: 'source' }, // compatible (string ⊂ json)
    { source: 'kineticflux.current_date', sourceOutput: 'date', target: 'kineticflux.loop', targetInput: 'endVertexId' }, // incompatible (SVC-BUG-198 review-fix: noHandle:true rejects the edge even though STRING would otherwise accept a 'string' output)
  ];

  it.each(pairs)('$source.$sourceOutput -> $target.$targetInput: tool inclusion matches add_edge acceptance', async ({ source, sourceOutput, target, targetInput }) => {
    const result = await compatibleFor(target, targetInput);
    const toolIncludes = includes(result, source, sourceOutput);

    let addEdgeAccepts = true;
    try {
      validateHandleConnection(manifests, source, sourceOutput, target, targetInput);
    } catch {
      addEdgeAccepts = false;
    }

    expect(toolIncludes).toBe(addEdgeAccepts);
  });

  // Direct primitive-level parity (no manifest indirection): for a spread of
  // (sourceType, accepts) pairs, wireTypeSatisfies itself is the single source
  // of truth both call sites must agree on.
  it.each([
    ['LlmClient', ['LlmClient'], true],
    ['LlmClient', ['Tool[]'], false],
    ['string', ['json'], true],
    ['number', ['json'], true],
    ['file', ['json'], false],
    ['file', ['file'], true],
  ] as const)('wireTypeSatisfies(%s, %j) === %s', (sourceType, accepts, expected) => {
    expect(wireTypeSatisfies(sourceType, accepts)).toBe(expected);
  });

  it('effectiveAcceptsForNonHandleInput(STRING) matches what the tool used for the STRING-input test above', () => {
    expect(effectiveAcceptsForNonHandleInput('STRING')).toEqual(['string', 'json', 'number', 'boolean', 'RunError']);
  });
});
