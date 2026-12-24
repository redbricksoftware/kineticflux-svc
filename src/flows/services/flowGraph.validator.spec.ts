jest.mock('@kineticflux/runner', () => ({
  ALL_MANIFESTS: [],
  augmentAllManifestsWithErrorPort: (m: ReadonlyArray<unknown>) => m,
}));

import { EntityManager, FindOperator } from 'typeorm';
import {
  COMPONENT_NODE_TYPE,
  ComponentCategoryENUM,
  ComponentKindENUM,
  type ComponentManifestDTO,
  FlowEdgeKindENUM,
  FlowGraph,
  FlowIoTypeENUM,
  InputTypeENUM,
  SecretRef,
  type ValidationError,
  VERTEX_SAMPLE_OUTPUTS_KEY,
  type VertexOutputSampleDTO,
  VertexSampleSourceENUM,
} from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { FlowGraphValidator } from './flowGraph.validator.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER_ORG = '22222222-2222-2222-2222-222222222222';

// The fake EntityManager filters by both secretRefId AND organizationId — mirrors
// the post-fix behavior where the svc-side validator scopes its SecretRef
// fetch to the requesting org so the MissingOrgFilter guard is satisfied and
// cross-org refs are filtered out at the DB layer (not the application layer).
const buildEntityManager = (refs: Partial<SecretRef>[]): EntityManager =>
  ({
    find: (_entity: unknown, opts: { where: { secretRefId: FindOperator<string[]>; organizationId?: string } }) => {
      const ids: string[] = opts.where.secretRefId.value;
      return Promise.resolve(
        refs.filter((r) => {
          if (r.secretRefId === undefined || !ids.includes(r.secretRefId)) return false;
          if (opts.where.organizationId !== undefined && r.organizationId !== opts.where.organizationId) return false;
          return true;
        }),
      );
    },
  }) as unknown as EntityManager;

// Manifests covering every input type used in tests.
const FULL_MANIFEST: ComponentManifestDTO = {
  componentId: 'test.full',
  vendor: 'test',
  name: 'full',
  displayName: 'Full',
  description: '',
  icon: '',
  category: ComponentCategoryENUM.CONNECTOR,
  kind: ComponentKindENUM.ACTION,
  version: 1,
  changelog: [],
  inputs: [
    { type: InputTypeENUM.STRING, name: 'sReq', displayName: 'sReq', required: true },
    { type: InputTypeENUM.STRING, name: 'sOpt', displayName: 'sOpt' },
    { type: InputTypeENUM.MULTILINE_STRING, name: 'mls', displayName: 'mls' },
    { type: InputTypeENUM.DROPDOWN, name: 'dd', displayName: 'dd', options: ['a', 'b'] },
    { type: InputTypeENUM.MULTISELECT, name: 'ms', displayName: 'ms', options: ['x', 'y', 'z'] },
    { type: InputTypeENUM.BOOLEAN, name: 'bl', displayName: 'bl' },
    { type: InputTypeENUM.INTEGER, name: 'it', displayName: 'it' },
    { type: InputTypeENUM.DATA, name: 'dt', displayName: 'dt' },
    { type: InputTypeENUM.SECRET, name: 'sec', displayName: 'sec' },
    { type: InputTypeENUM.SECRET_FILE, name: 'sfile', displayName: 'sfile', fileTypes: ['.pem'] },
    { type: InputTypeENUM.TAB, name: 'tb', displayName: 'tb', options: ['p', 'q'] },
    { type: InputTypeENUM.HANDLE, name: 'hand', displayName: 'hand', accepts: 'X' },
  ],
  outputs: [{ type: 'HANDLE', name: 'out', displayName: 'Out', handleType: 'X' }],
};
const PRODUCER: ComponentManifestDTO = {
  componentId: 'test.producer',
  vendor: 'test',
  name: 'producer',
  displayName: 'Producer',
  description: '',
  icon: '',
  category: ComponentCategoryENUM.CONNECTOR,
  kind: ComponentKindENUM.ACTION,
  version: 1,
  changelog: [],
  inputs: [],
  outputs: [{ type: 'HANDLE', name: 'out', displayName: 'Out', handleType: 'X' }],
};
// Mirrors the §1.3 LLM-component shape: a provider dropdown plus N gated
// per-provider Input.connectorInstance fields (one required per provider).
// Used to verify that input-level `activeWhen` skips required-ness uniformly,
// not just for SECRET / SECRET_FILE.
const GATED_MANIFEST: ComponentManifestDTO = {
  componentId: 'test.gated',
  vendor: 'test',
  name: 'gated',
  displayName: 'Gated',
  description: '',
  icon: '',
  category: ComponentCategoryENUM.CONNECTOR,
  kind: ComponentKindENUM.ACTION,
  version: 1,
  changelog: [],
  inputs: [
    { type: InputTypeENUM.DROPDOWN, name: 'provider', displayName: 'Provider', options: ['anthropic', 'openai'], required: true },
    {
      type: InputTypeENUM.CONNECTOR_INSTANCE,
      name: 'anthropicCredential',
      displayName: 'Anthropic Credential',
      vendor: 'anthropic',
      required: true,
      dependsOn: ['provider'],
      activeWhen: { provider: 'anthropic' },
    },
    {
      type: InputTypeENUM.CONNECTOR_INSTANCE,
      name: 'openaiCredential',
      displayName: 'OpenAI Credential',
      vendor: 'openai',
      required: true,
      dependsOn: ['provider'],
      activeWhen: { provider: 'openai' },
    },
    // Non-CONNECTOR_INSTANCE gated string proves the gate applies uniformly.
    {
      type: InputTypeENUM.STRING,
      name: 'openaiOrganization',
      displayName: 'OpenAI Organization',
      required: true,
      dependsOn: ['provider'],
      activeWhen: { provider: 'openai' },
    },
  ],
  outputs: [{ type: 'HANDLE', name: 'out', displayName: 'Out', handleType: 'X' }],
};
// Carries the three structured-config inputs that get a SHALLOW shape check
// (CONNECTOR_INSTANCE → id string; JSON_SCHEMA / DATA_MAPPER_CONFIG → object).
// All optional so a missing value is skipped and only a PRESENT value is
// shape-checked.
const STRUCTURED_MANIFEST: ComponentManifestDTO = {
  componentId: 'test.structured',
  vendor: 'test',
  name: 'structured',
  displayName: 'Structured',
  description: '',
  icon: '',
  category: ComponentCategoryENUM.CONNECTOR,
  kind: ComponentKindENUM.ACTION,
  version: 1,
  changelog: [],
  inputs: [
    { type: InputTypeENUM.CONNECTOR_INSTANCE, name: 'conn', displayName: 'conn', vendor: 'slack' },
    { type: InputTypeENUM.JSON_SCHEMA, name: 'schema', displayName: 'schema' },
    { type: InputTypeENUM.DATA_MAPPER_CONFIG, name: 'mapper', displayName: 'mapper' },
  ],
  outputs: [],
};
const MANIFESTS = [FULL_MANIFEST, PRODUCER, GATED_MANIFEST, STRUCTURED_MANIFEST];

const node = (id: string, componentId: string, data: Record<string, unknown> = {}): FlowGraph['nodes'][number] => ({
  id,
  type: COMPONENT_NODE_TYPE,
  position: { x: 0, y: 0 },
  data: { componentId, ...data },
});

const UUID = '11111111-1111-4111-8111-111111111111';
const missing = (errs: readonly { code: string; nodeId?: string }[], nodeId: string) => errs.filter((e) => e.code === 'MISSING_REQUIRED_INPUT' && e.nodeId === nodeId);

const emptyGraph = (): FlowGraph => ({
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

describe('FlowGraphValidator — structural primitives', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('returns empty errors for a valid empty graph', async () => {
    expect(await v.validate(emptyGraph(), ORG, buildEntityManager([]))).toEqual([]);
  });

  it('detects DUPLICATE_NODE_ID', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.producer'), node('n', 'test.producer')];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'DUPLICATE_NODE_ID', nodeId: 'n' });
  });

  it('detects DUPLICATE_EDGE_ID', async () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.producer'), node('b', 'test.full')];
    g.edges = [
      { id: 'e', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'hand' },
      { id: 'e', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'hand' },
    ];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'DUPLICATE_EDGE_ID', edgeId: 'e' });
  });

  it('detects EDGE_DANGLING_SOURCE', async () => {
    const g = emptyGraph();
    g.nodes = [node('b', 'test.full', { sReq: 'x' })];
    g.edges = [{ id: 'd', source: 'ghost', target: 'b', sourceHandle: 'out', targetHandle: 'hand' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'EDGE_DANGLING_SOURCE', edgeId: 'd', nodeId: 'ghost' });
  });

  it('detects EDGE_DANGLING_TARGET', async () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.producer')];
    g.edges = [{ id: 'd', source: 'a', target: 'ghost', sourceHandle: 'out', targetHandle: 'hand' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'EDGE_DANGLING_TARGET', edgeId: 'd', nodeId: 'ghost' });
  });

  it('detects CYCLE_DETECTED', async () => {
    // Two nodes, both with handle inputs/outputs of compatible types, edges form a 2-cycle.
    const cycleManifest: ComponentManifestDTO = {
      ...PRODUCER,
      componentId: 'test.cycler',
      name: 'cycler',
      inputs: [{ type: InputTypeENUM.HANDLE, name: 'inp', displayName: 'inp', accepts: 'X' }],
      outputs: [{ type: 'HANDLE', name: 'out', displayName: 'Out', handleType: 'X' }],
    };
    const v2 = new FlowGraphValidator([cycleManifest]);
    const g = emptyGraph();
    g.nodes = [node('a', 'test.cycler'), node('b', 'test.cycler')];
    g.edges = [
      { id: 'e1', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'inp' },
      { id: 'e2', source: 'b', target: 'a', sourceHandle: 'out', targetHandle: 'inp' },
    ];
    const errs = await v2.validate(g, ORG, buildEntityManager([]));
    const cycle = errs.find((e) => e.code === 'CYCLE_DETECTED');
    expect(cycle).toBeDefined();
    expect(cycle?.nodeIds).toEqual(expect.arrayContaining(['a', 'b']));
  });
});

describe('FlowGraphValidator — per-node component validation', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('rejects a node with an unknown componentId', async () => {
    const g = emptyGraph();
    g.nodes = [node('x', 'nope.gone')];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'UNKNOWN_COMPONENT_ID',
      nodeId: 'x',
      componentId: 'nope.gone',
    });
  });

  it('rejects a node whose type is not COMPONENT_NODE_TYPE', async () => {
    const g = emptyGraph();
    g.nodes = [{ id: 'l', type: 'httpRequest', position: { x: 0, y: 0 }, data: {} }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'UNKNOWN_COMPONENT_ID',
      nodeId: 'l',
      componentId: '<missing>',
    });
  });

  it('misses no required input that has a default, unless it was emptied (svc-059-08)', async () => {
    const withDefault = (value: unknown) => ({ ...FULL_MANIFEST, inputs: [{ type: InputTypeENUM.STRING, name: 'sReq', displayName: 'sReq', required: true, value }] }) as ComponentManifestDTO;
    const errors = async (value: unknown, data: object) => {
      const g = { nodes: [{ id: 'n', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.full', ...data } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } as unknown as FlowGraph;
      return (await new FlowGraphValidator([withDefault(value)]).validateCompleteness(g, ORG, buildEntityManager([]))).map((e) => e.code);
    };
    expect(await errors('main', {})).toEqual([]);
    expect(await errors('main', { sReq: '' })).toEqual(['MISSING_REQUIRED_INPUT']);
    expect(await errors('', {})).toEqual(['MISSING_REQUIRED_INPUT']);
  });

  it('reports MISSING_REQUIRED_INPUT for unset required inputs', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full')];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n', inputName: 'sReq' });
  });

  // svc-058-03 / svc-059-02: the run takes the value of the edge before it asks for the input.
  it.each([
    ['blank', { sReq: '' }],
    ['absent', {}],
  ])('a required input that is %s passes when a step supplies it', async (_name, data) => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', data)];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'sReq' }];
    expect(await v.validateCompleteness(g, ORG, buildEntityManager([]))).toEqual([]);
  });

  it.each([
    ['another input', { source: 'p', targetHandle: 'sOpt' }],
    ['a step that is not there', { source: 'gone', targetHandle: 'sReq' }],
  ])('but not when the edge belongs to %s', async (_name, edge) => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', {})];
    g.edges = [{ id: 'e', target: 'c', sourceHandle: 'out', ...edge }];
    expect(await v.validateCompleteness(g, ORG, buildEntityManager([]))).toEqual([{ code: 'MISSING_REQUIRED_INPUT', nodeId: 'c', inputName: 'sReq' }]);
  });

  it('a value typed into a wired input still has to have the right type', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', { sReq: 5 })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'sReq' }];
    expect(await v.validateCompleteness(g, ORG, buildEntityManager([]))).toEqual([expect.objectContaining({ code: 'INVALID_TYPE', inputName: 'sReq' })]);
  });

  it('does not report MISSING_REQUIRED_INPUT when value is the empty string', async () => {
    // empty string '' counts as missing for required inputs
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: '' })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n', inputName: 'sReq' });
  });

  it('passes when required input has a non-empty string', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok' })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.find((e) => e.code === 'MISSING_REQUIRED_INPUT')).toBeUndefined();
  });

  it('reports UNKNOWN_INPUT for keys not in the manifest', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', mystery: 1 })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'UNKNOWN_INPUT', nodeId: 'n', inputName: 'mystery' });
  });

  it('does not flag componentId itself as UNKNOWN_INPUT', async () => {
    // node.data carries componentId alongside input values; it's the discriminator,
    // not an input.
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok' })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.find((e) => e.code === 'UNKNOWN_INPUT' && e.inputName === 'componentId')).toBeUndefined();
  });

  it('does not flag componentVersion as UNKNOWN_INPUT for any component', async () => {
    // Every saved component vertex carries componentVersion (stamped on insert
    // and by normalizeFlowForSave for legacy rows). It's per-node metadata for
    // the upgrade pipeline, not an input.
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', componentVersion: 1 })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code === 'UNKNOWN_INPUT' && e.inputName === 'componentVersion')).toEqual([]);
  });

  it('does not flag __sampleOutputs (vertex output samples) as UNKNOWN_INPUT on save OR publish', async () => {
    // __sampleOutputs (VERTEX_SAMPLE_OUTPUTS_KEY) is a design-reserved persisted
    // node.data key holding VertexOutputSampleDTO[] (vertex-samples feature,
    // 2026-07-25). It is NOT a manifest input on any component, so before the
    // exemption any vertex carrying stored samples produced UNKNOWN_INPUT →
    // FlowService.validateGraphStructure turned it into a 422 on BOTH save
    // (updateData → validateStructure) AND publish (validateGraphFull).
    const g = emptyGraph();
    g.nodes = [
      node('n', 'test.full', {
        sReq: 'ok',
        [VERTEX_SAMPLE_OUTPUTS_KEY]: [{ label: 'Example', data: { id: 1 }, source: VertexSampleSourceENUM.USER_PASTED }] satisfies VertexOutputSampleDTO[],
      }),
    ];
    const isSampleUnknownInput = (e: ValidationError): boolean => e.code === 'UNKNOWN_INPUT' && 'inputName' in e && e.inputName === VERTEX_SAMPLE_OUTPUTS_KEY;
    // Save path (structural pass only)
    expect(v.validateStructure(g).filter(isSampleUnknownInput)).toEqual([]);
    // Publish path (full validate = structural + completeness)
    expect((await v.validate(g, ORG, buildEntityManager([]))).filter(isSampleUnknownInput)).toEqual([]);
  });

  describe('input-level activeWhen — skips required-ness for inactive inputs', () => {
    it('skips MISSING_REQUIRED_INPUT for an inactive CONNECTOR_INSTANCE when activeWhen evaluates false', async () => {
      // provider=openai → anthropicCredential's activeWhen { provider: 'anthropic' } is false → must not flag missing.
      const g = emptyGraph();
      g.nodes = [node('n', 'test.gated', { provider: 'openai', openaiCredential: 'inst-openai-1', openaiOrganization: 'acme' })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'MISSING_REQUIRED_INPUT' && e.inputName === 'anthropicCredential')).toBeUndefined();
    });

    it('still emits MISSING_REQUIRED_INPUT for the ACTIVE CONNECTOR_INSTANCE when its value is missing', async () => {
      // provider=anthropic → anthropicCredential is active+required+missing → MUST flag.
      const g = emptyGraph();
      g.nodes = [node('n', 'test.gated', { provider: 'anthropic' })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs).toContainEqual({ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n', inputName: 'anthropicCredential' });
    });

    it('skips MISSING_REQUIRED_INPUT for an inactive STRING input — gate is uniform across input types', async () => {
      // provider=anthropic → openaiOrganization (gated to openai) is inactive → must not flag.
      const g = emptyGraph();
      g.nodes = [node('n', 'test.gated', { provider: 'anthropic', anthropicCredential: 'inst-anth-1' })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'MISSING_REQUIRED_INPUT' && e.inputName === 'openaiOrganization')).toBeUndefined();
    });

    it('takes no notice of a template in an inactive input (svc-059-09)', async () => {
      const manifest = {
        ...GATED_MANIFEST,
        inputs: [
          { type: InputTypeENUM.DROPDOWN, name: 'provider', displayName: 'Provider', options: ['anthropic', 'openai'] },
          { type: InputTypeENUM.STRING, name: 'baseUrl', displayName: 'Base URL', activeWhen: { provider: 'openai' } },
        ],
      } as ComponentManifestDTO;
      const codes = async (provider: string) => {
        const g = { nodes: [{ id: 'n', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: manifest.componentId, provider, baseUrl: '{{deleted-step.out}}' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } as unknown as FlowGraph;
        return (await new FlowGraphValidator([manifest]).validateCompleteness(g, ORG, buildEntityManager([]))).map((e) => e.code);
      };
      expect(await codes('anthropic')).toEqual([]);
      expect(await codes('openai')).toEqual(['TEMPLATE_UNKNOWN_NODE_REF']);
    });

    it('checks the template of an input that a wired choice can bring into play, whatever choice is stored', async () => {
      const manifest = {
        ...GATED_MANIFEST,
        inputs: [
          { type: InputTypeENUM.DROPDOWN, name: 'provider', displayName: 'Provider', options: ['anthropic', 'openai'] },
          { type: InputTypeENUM.STRING, name: 'baseUrl', displayName: 'Base URL', activeWhen: { provider: 'openai' } },
        ],
      } as ComponentManifestDTO;
      const at = { type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 } };
      const g = {
        nodes: [
          { ...at, id: 'from', data: { componentId: manifest.componentId, provider: 'anthropic' } },
          { ...at, id: 'n', data: { componentId: manifest.componentId, provider: 'anthropic', baseUrl: '{{deleted-step.out}}' } },
        ],
        edges: [{ id: 'e', source: 'from', target: 'n', sourceHandle: 'out', targetHandle: 'provider' }],
        viewport: { x: 0, y: 0, zoom: 1 },
      } as unknown as FlowGraph;
      const errors = await new FlowGraphValidator([manifest]).validateCompleteness(g, ORG, buildEntityManager([]));
      expect(errors).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: 'n' }));
    });

    it('treats activeWhen as inactive when the gating input is missing from node.data', async () => {
      // provider not set at all → every activeWhen-gated input is inactive → no MISSING for them.
      // (provider itself is still required and will flag.)
      const g = emptyGraph();
      g.nodes = [node('n', 'test.gated', {})];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      const gatedMissing = errs.filter((e) => e.code === 'MISSING_REQUIRED_INPUT' && (e.inputName === 'anthropicCredential' || e.inputName === 'openaiCredential' || e.inputName === 'openaiOrganization'));
      expect(gatedMissing).toEqual([]);
      // provider itself must still be flagged
      expect(errs).toContainEqual({ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n', inputName: 'provider' });
    });

    // The editor does not store a choice that was left at its default, and the run takes the default (svc-927-01).
    it('goes by the default of the gating input when none is stored', async () => {
      const inputs = GATED_MANIFEST.inputs.map((i) => (i.name === 'provider' ? { ...i, required: false, value: 'openai' } : i)) as ComponentManifestDTO['inputs'];
      const sut = new FlowGraphValidator([{ ...GATED_MANIFEST, inputs: [...inputs, { type: InputTypeENUM.SECRET, name: 'key', displayName: 'Key', activeWhen: { provider: 'openai' } }] }]);
      const g = emptyGraph();
      g.nodes = [node('n', 'test.gated', { key: 'gone' })];
      const errs = await sut.validate(g, ORG, buildEntityManager([]));
      expect(errs).toHaveLength(3);
      expect(errs).toEqual(
        expect.arrayContaining([
          { code: 'MISSING_REQUIRED_INPUT', nodeId: 'n', inputName: 'openaiCredential' },
          { code: 'MISSING_REQUIRED_INPUT', nodeId: 'n', inputName: 'openaiOrganization' },
          { code: 'SECRET_REF_NOT_FOUND', nodeId: 'n', inputName: 'key', secretRefId: '' },
        ]),
      );
    });

    // The value of the edge is only known in the run, which does not take the default then (svc-940-01).
    it.each([
      ['core.sms-send', { awsSnsCredential: UUID, to: '+1', from: '+2', body: 'Hi' }],
      ['core.database-query', { mysqlConnection: UUID, sql: 'select 1' }],
    ])('does not go by the default of a choice that comes over an edge: %s', async (componentId, data) => {
      const sut = new FlowGraphValidator([GATED_MANIFEST, ...ALL_MANIFESTS.filter((m) => m.componentId === componentId)]);
      const g = emptyGraph();
      g.nodes = [node('src', 'test.gated'), node('n', componentId, data)];
      expect(missing(await sut.validateCompleteness(g, ORG, buildEntityManager([])), 'n')).toHaveLength(1);

      g.edges = [{ id: 'e', source: 'src', target: 'n', sourceHandle: 'out', targetHandle: 'provider' }];
      expect(missing(await sut.validateCompleteness(g, ORG, buildEntityManager([])), 'n')).toEqual([]);
    });

    it('does not look for the secret of the default when the choice comes over an edge', async () => {
      const inputs = [
        ...GATED_MANIFEST.inputs.map((i) => (i.name === 'provider' ? { ...i, required: false, value: 'openai' } : i)),
        { type: InputTypeENUM.SECRET, name: 'key', displayName: 'Key', activeWhen: { provider: 'openai' } },
      ] as ComponentManifestDTO['inputs'];
      const g = emptyGraph();
      g.nodes = [node('src', 'test.gated'), node('n', 'test.gated', { key: 'gone' })];
      g.edges = [{ id: 'e', source: 'src', target: 'n', sourceHandle: 'out', targetHandle: 'provider' }];
      const errs = await new FlowGraphValidator([{ ...GATED_MANIFEST, inputs }]).validate(g, ORG, buildEntityManager([]));
      expect(errs.filter((e) => e.code === 'SECRET_REF_NOT_FOUND')).toEqual([]);
    });
  });
});

describe('FlowGraphValidator — per-input-type validation', () => {
  const v = new FlowGraphValidator(MANIFESTS);
  const withReq = (extra: Record<string, unknown>) => ({ sReq: 'ok', ...extra });

  it('DROPDOWN value not in options -> INVALID_ENUM_VALUE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ dd: 'nope' }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'INVALID_ENUM_VALUE',
      nodeId: 'n',
      inputName: 'dd',
      value: 'nope',
      allowed: ['a', 'b'],
    });
  });

  describe('DROPDOWN with optionsByDep / loadOptions (per-dep + dynamic load)', () => {
    const DEP_MANIFEST: ComponentManifestDTO = {
      componentId: 'test.dep',
      vendor: 'test',
      name: 'dep',
      displayName: 'Dep',
      description: '',
      icon: '',
      category: ComponentCategoryENUM.CONNECTOR,
      kind: ComponentKindENUM.ACTION,
      version: 1,
      changelog: [],
      inputs: [
        { type: InputTypeENUM.DROPDOWN, name: 'provider', displayName: 'provider', options: ['anthropic', 'openai', 'ollama'] },
        {
          type: InputTypeENUM.DROPDOWN,
          name: 'model',
          displayName: 'model',
          options: ['claude-x'],
          dependsOn: ['provider'],
          optionsByDep: {
            anthropic: ['claude-x'],
            openai: ['gpt-x'],
          },
          loadOptions: {
            source: 'svc',
            allowedHosts: ['localhost'],
            activeWhen: { provider: 'ollama' },
          },
        },
      ],
      outputs: [],
    };
    const vDep = new FlowGraphValidator([DEP_MANIFEST]);

    it('honors optionsByDep when dep value selects a per-dep list (openai → gpt-x)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.dep', { provider: 'openai', model: 'gpt-x' })];
      const errs = await vDep.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'INVALID_ENUM_VALUE' && 'inputName' in e && e.inputName === 'model')).toBeUndefined();
    });

    it('rejects values not in the matched per-dep list (openai → claude-x is invalid)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.dep', { provider: 'openai', model: 'claude-x' })];
      const errs = await vDep.validate(g, ORG, buildEntityManager([]));
      expect(errs).toContainEqual(
        expect.objectContaining({
          code: 'INVALID_ENUM_VALUE',
          inputName: 'model',
          value: 'claude-x',
          allowed: ['gpt-x'],
        }),
      );
    });

    it('accepts any non-empty string when loadOptions.activeWhen matches (ollama → llama3.1:8b)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.dep', { provider: 'ollama', model: 'llama3.1:8b' })];
      const errs = await vDep.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'INVALID_ENUM_VALUE' && 'inputName' in e && e.inputName === 'model')).toBeUndefined();
    });

    it('falls back to flat options when dep value has no per-dep entry and loadOptions inactive', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.dep', { provider: 'unknown', model: 'claude-x' })];
      const errs = await vDep.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'INVALID_ENUM_VALUE' && 'inputName' in e && e.inputName === 'model')).toBeUndefined();
    });
  });

  it('TAB value not in options -> INVALID_ENUM_VALUE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ tb: 'nope' }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(
      expect.objectContaining({
        code: 'INVALID_ENUM_VALUE',
        inputName: 'tb',
        value: 'nope',
      }),
    );
  });

  it('MULTISELECT one bad value -> INVALID_ENUM_VALUE per offender', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ ms: ['x', 'bad', 'worse'] }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ inputName: 'ms', value: 'bad' }));
    expect(errs).toContainEqual(expect.objectContaining({ inputName: 'ms', value: 'worse' }));
    expect(errs.filter((e) => e.code === 'INVALID_ENUM_VALUE' && e.inputName === 'ms')).toHaveLength(2);
  });

  it('MULTISELECT INVALID_ENUM_VALUE.allowed is a COPY, not the shared manifest options array', async () => {
    // Mutation safety: DROPDOWN/TAB return `[...allowed]`; MULTISELECT must too,
    // so a downstream mutation of ValidationError.allowed can't corrupt the
    // process-wide manifest's readonly `options` array.
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ ms: ['bad'] }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    const enumErr = errs.find((e) => e.code === 'INVALID_ENUM_VALUE' && 'inputName' in e && e.inputName === 'ms') as (ValidationError & { allowed: readonly string[] }) | undefined;
    expect(enumErr).toBeDefined();
    const msOptions = (FULL_MANIFEST.inputs.find((i) => i.name === 'ms') as { options: readonly string[] }).options;
    expect(enumErr!.allowed).toEqual(['x', 'y', 'z']);
    expect(enumErr!.allowed).not.toBe(msOptions);
  });

  it('BOOLEAN with non-bool -> INVALID_TYPE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ bl: 'yes' }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'bl', expected: 'boolean' });
  });

  it('INTEGER with float -> INVALID_TYPE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ it: 1.5 }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'it', expected: 'integer' });
  });

  it('INTEGER with string -> INVALID_TYPE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ it: '12' }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'INVALID_TYPE', inputName: 'it' }));
  });

  it('STRING with non-string -> INVALID_TYPE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ sOpt: 42 }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'sOpt', expected: 'string' });
  });

  it.each(['<a/>', 5, false, [1], { k: 1 }])('DATA takes any JSON value: %p (runner-161-02)', async (dt) => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ dt }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => 'inputName' in e && e.inputName === 'dt')).toEqual([]);
  });

  it('DATA null is allowed', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ dt: null }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.find((e) => e.code === 'INVALID_TYPE' && e.inputName === 'dt')).toBeUndefined();
  });

  it('SECRET / SECRET_FILE non-string -> INVALID_TYPE', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', withReq({ sec: 1, sfile: true }))];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'sec', expected: 'secretRefId' });
    expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'sfile', expected: 'secretRefId' });
  });

  it('does not emit a type error for a missing required input (only MISSING_REQUIRED_INPUT)', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', {/* sReq missing */})];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    const sReqErrors = errs.filter((e) => 'inputName' in e && e.inputName === 'sReq');
    expect(sReqErrors).toHaveLength(1);
    expect(sReqErrors[0].code).toBe('MISSING_REQUIRED_INPUT');
  });

  // Shallow shape checks for the structured-config inputs (added 2026-05-31).
  // Deep semantics (instance existence/vendor, JSON-Schema/mapper validity) are
  // delegated to the resolver / component build, not asserted here.
  describe('structured-config inputs — shallow shape', () => {
    it('CONNECTOR_INSTANCE accepts a string id', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { conn: 'ci_abc123' })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'INVALID_TYPE' && e.inputName === 'conn')).toBeUndefined();
    });

    it('CONNECTOR_INSTANCE with non-string -> INVALID_TYPE (connectorInstanceId)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { conn: 12345 })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'conn', expected: 'connectorInstanceId' });
    });

    it('JSON_SCHEMA accepts an object (incl. empty {})', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { schema: {} })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'INVALID_TYPE' && e.inputName === 'schema')).toBeUndefined();
    });

    it('JSON_SCHEMA with a string -> INVALID_TYPE (object)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { schema: 'not-an-object' })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'schema', expected: 'object' });
    });

    it('JSON_SCHEMA with an array -> INVALID_TYPE (object)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { schema: [1, 2, 3] })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'schema', expected: 'object' });
    });

    it('DATA_MAPPER_CONFIG accepts an object', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { mapper: { rules: [] } })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs.find((e) => e.code === 'INVALID_TYPE' && e.inputName === 'mapper')).toBeUndefined();
    });

    it('DATA_MAPPER_CONFIG with a string -> INVALID_TYPE (object)', async () => {
      const g = emptyGraph();
      g.nodes = [node('n', 'test.structured', { mapper: 'oops' })];
      const errs = await v.validate(g, ORG, buildEntityManager([]));
      expect(errs).toContainEqual({ code: 'INVALID_TYPE', nodeId: 'n', inputName: 'mapper', expected: 'object' });
    });
  });
});

describe('FlowGraphValidator — edges (component-only)', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('accepts a compatible HANDLE-typed edge', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'hand' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });

  it('rejects mismatched handleType -> HANDLE_TYPE_MISMATCH', async () => {
    const otherProducer: ComponentManifestDTO = {
      ...PRODUCER,
      componentId: 'test.other_producer',
      name: 'other_producer',
      outputs: [{ type: 'HANDLE', name: 'out', displayName: 'Out', handleType: 'Y' }],
    };
    const v2 = new FlowGraphValidator([...MANIFESTS, otherProducer]);
    const g = emptyGraph();
    g.nodes = [node('p', 'test.other_producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'hand' }];
    const errs = await v2.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'HANDLE_TYPE_MISMATCH',
      edgeId: 'e',
      sourceHandleType: 'Y',
      targetAccepts: ['X'],
    });
  });

  it('rejects unknown source handle -> UNKNOWN_OUTPUT_HANDLE', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'nope', targetHandle: 'hand' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'UNKNOWN_OUTPUT_HANDLE',
      edgeId: 'e',
      sourceNodeId: 'p',
      sourceHandle: 'nope',
    });
  });

  it('rejects unknown target handle -> UNKNOWN_INPUT_HANDLE', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'nope' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'UNKNOWN_INPUT_HANDLE',
      edgeId: 'e',
      targetNodeId: 'c',
      targetHandle: 'nope',
    });
  });

  it('rejects edge from HANDLE output with incompatible handleType into a STRING input -> HANDLE_TYPE_MISMATCH', async () => {
    // PRODUCER's `out` is a HANDLE-typed output (handleType 'X' — not in the
    // STRING input's effective accepts list ['string','json','number','boolean']).
    // After the per-input-handle-override expansion, HANDLE→non-HANDLE is now
    // allowed when handleTypes are compatible — so an INCOMPATIBLE handleType
    // surfaces as HANDLE_TYPE_MISMATCH (more informative) rather than the old
    // blanket INPUT_TYPE_INCOMPATIBLE.
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'sReq' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'HANDLE_TYPE_MISMATCH',
      edgeId: 'e',
      sourceHandleType: 'X',
      targetAccepts: ['string', 'json', 'number', 'boolean', 'RunError'],
    });
  });
});

describe('FlowGraphValidator — scalar wire types (audit W5)', () => {
  // A producer with a schema-derived 'number' DATA output (runner manifestOf
  // types z.number() outputs) and consumers covering INTEGER + json-HANDLE.
  const NUMBER_PRODUCER: ComponentManifestDTO = {
    ...PRODUCER,
    componentId: 'test.num_producer',
    name: 'num_producer',
    outputs: [{ type: 'DATA', name: 'count', displayName: 'Count', handleType: 'number' }],
  };
  const JSON_HANDLE_CONSUMER: ComponentManifestDTO = {
    ...PRODUCER,
    componentId: 'test.json_handle',
    name: 'json_handle',
    inputs: [{ type: InputTypeENUM.HANDLE, name: 'source', displayName: 'Source', accepts: 'json' }],
    outputs: [],
  };
  const v = new FlowGraphValidator([...MANIFESTS, NUMBER_PRODUCER, JSON_HANDLE_CONSUMER]);

  it('accepts number → INTEGER input (the W5 payoff)', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.num_producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'count', targetHandle: 'it' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toEqual([]);
  });

  it('accepts number → json-accepting HANDLE input (scalar⊂json, no regression)', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.num_producer'), node('c', 'test.json_handle')];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'count', targetHandle: 'source' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toEqual([]);
  });

  it('still rejects a non-scalar handle type into a json-accepting HANDLE input', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.producer'), node('c', 'test.json_handle')];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: 'out', targetHandle: 'source' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toContainEqual(expect.objectContaining({ code: 'HANDLE_TYPE_MISMATCH', sourceHandleType: 'X' }));
  });
});

describe('FlowGraphValidator — error edges (__error__ / RunError, audit W1+W2)', () => {
  // Mirrors what ComponentsModule's ManifestsProvider now serves: every ACTION
  // manifest carries the executor-injected __error__ port. The fixtures declare
  // it explicitly (the augmentation itself is runner-tested).
  const ERROR_PRODUCER: ComponentManifestDTO = {
    ...PRODUCER,
    componentId: 'test.err_producer',
    name: 'err_producer',
    outputs: [...PRODUCER.outputs, { type: 'HANDLE', name: '__error__', displayName: 'Error', handleType: 'RunError', errorPort: true }],
  };
  const ERROR_HANDLER: ComponentManifestDTO = {
    ...PRODUCER,
    componentId: 'test.err_handler',
    name: 'err_handler',
    inputs: [{ type: InputTypeENUM.HANDLE, name: 'caughtError', displayName: 'Caught Error', accepts: 'RunError' }],
    outputs: [],
  };
  const v = new FlowGraphValidator([...MANIFESTS, ERROR_PRODUCER, ERROR_HANDLER]);

  it('accepts __error__ → error-handler caughtError (RunError HANDLE input)', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.err_producer'), node('h', 'test.err_handler')];
    g.edges = [{ id: 'e', source: 'p', target: 'h', sourceHandle: '__error__', targetHandle: 'caughtError' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toEqual([]);
  });

  it('accepts __error__ → STRING input (RunError is stringifiable, W2 parity with web)', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.err_producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: '__error__', targetHandle: 'sReq' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toEqual([]);
  });

  it('accepts __error__ → DATA input (W2 parity with web)', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.err_producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: '__error__', targetHandle: 'dt' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toEqual([]);
  });

  it('still rejects __error__ → INTEGER input (RunError not coercible to a number)', async () => {
    const g = emptyGraph();
    g.nodes = [node('p', 'test.err_producer'), node('c', 'test.full', { sReq: 'ok' })];
    g.edges = [{ id: 'e', source: 'p', target: 'c', sourceHandle: '__error__', targetHandle: 'it' }];
    expect(await v.validate(g, ORG, buildEntityManager([]))).toContainEqual({
      code: 'HANDLE_TYPE_MISMATCH',
      edgeId: 'e',
      sourceHandleType: 'RunError',
      targetAccepts: ['number', 'string'],
    });
  });
});

describe('FlowGraphValidator — secret-ref bindings', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('valid SECRET ref -> no error', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', sec: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })];
    const errs = await v.validate(g, ORG, buildEntityManager([{ secretRefId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', organizationId: ORG, isActive: true, vaultPath: 'p' }]));
    expect(errs.find((e) => e.code === 'SECRET_REF_NOT_FOUND')).toBeUndefined();
  });

  it('does not repeat a text that is no id, nor look for it: it may be a password in the wrong field (svc-1033-01)', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', sec: 'Hunter2' })];
    const find = jest.fn(() => Promise.resolve([]));
    expect(await v.validate(g, ORG, { find } as unknown as EntityManager)).toContainEqual({ code: 'SECRET_REF_NOT_FOUND', nodeId: 'n', inputName: 'sec', secretRefId: '' });
    expect(find).not.toHaveBeenCalled();
  });

  it('SECRET_REF_NOT_FOUND when not in DB', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', sec: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'SECRET_REF_NOT_FOUND',
      nodeId: 'n',
      inputName: 'sec',
      secretRefId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
  });

  it('cross-org refs collapse into SECRET_REF_NOT_FOUND (no information disclosure that the ID exists in another org)', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', sec: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' })];
    const errs = await v.validate(g, ORG, buildEntityManager([{ secretRefId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', organizationId: OTHER_ORG, isActive: true, vaultPath: 'p' }]));
    expect(errs).toContainEqual({
      code: 'SECRET_REF_NOT_FOUND',
      nodeId: 'n',
      inputName: 'sec',
      secretRefId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    });
    // And specifically: NEVER emits the WRONG_ORG diagnostic, which would have
    // leaked the existence of the ref in the other org.
    expect(errs.find((e) => e.code === 'SECRET_REF_WRONG_ORG')).toBeUndefined();
  });

  it('SECRET_REF_INACTIVE when ref is soft-deleted', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', sec: 'cccccccc-cccc-cccc-cccc-cccccccccccc' })];
    const errs = await v.validate(g, ORG, buildEntityManager([{ secretRefId: 'cccccccc-cccc-cccc-cccc-cccccccccccc', organizationId: ORG, isActive: false, vaultPath: 'p' }]));
    expect(errs).toContainEqual({
      code: 'SECRET_REF_INACTIVE',
      nodeId: 'n',
      inputName: 'sec',
      secretRefId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    });
  });

  it('SECRET_FILE follows the same binding rules', async () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.full', { sReq: 'ok', sfile: 'dddddddd-dddd-dddd-dddd-dddddddddddd' })];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({
      code: 'SECRET_REF_NOT_FOUND',
      nodeId: 'n',
      inputName: 'sfile',
      secretRefId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
    });
  });
});

// ─── Per-component config validation (data-mapper) ────────────────────────

describe('FlowGraphValidator — per-component config validation', () => {
  const DATA_MAPPER_MANIFEST: ComponentManifestDTO = {
    componentId: 'core.data-mapper',
    vendor: 'core',
    name: 'data-mapper',
    displayName: 'Data Mapper',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.LOGIC,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [{ type: InputTypeENUM.HANDLE, name: 'source', displayName: 'Source', accepts: 'json' }],
    outputs: [{ type: 'HANDLE', name: 'result', displayName: 'Result', handleType: 'json' }],
  };

  const validConfig = {
    mode: 'manual',
    source: { kind: 'json' },
    target: { kind: 'json' },
    mappings: [{ id: 'm1', scope: '$', sourcePath: '$.foo', targetPath: '$.bar', transforms: [] }],
    dynamicFields: [],
    outputMode: 'single',
    errorMode: 'fail',
    cacheMode: 'byHash',
  };

  function dataMapperNode(nodeId: string, config: object): FlowGraph['nodes'][number] {
    return {
      id: nodeId,
      type: COMPONENT_NODE_TYPE,
      position: { x: 0, y: 0 },
      data: { componentId: 'core.data-mapper', config },
    };
  }

  it('accepts a Data Mapper node with valid config', async () => {
    const v = new FlowGraphValidator([DATA_MAPPER_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [dataMapperNode('n1', validConfig)];

    const errs = await v.validate(g, ORG, buildEntityManager([]));
    // Full-equality (not filtered) — guarantees no sibling helper (e.g.
    // validateInputValues' UNKNOWN_INPUT for the `config` key) emits a
    // spurious error for valid Data Mapper graphs.
    expect(errs).toEqual([]);
  });

  it('rejects a Data Mapper node with __proto__ in targetPath', async () => {
    const v = new FlowGraphValidator([DATA_MAPPER_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [
      dataMapperNode('n1', {
        ...validConfig,
        mappings: [{ id: 'm1', scope: '$', sourcePath: '$.foo', targetPath: '$.__proto__.isAdmin', transforms: [] }],
      }),
    ];

    const errs = await v.validate(g, ORG, buildEntityManager([]));
    const configErrs = errs.filter((e) => e.code === 'INVALID_COMPONENT_CONFIG');
    expect(configErrs).toHaveLength(1);
    const err = configErrs[0];
    expect(err.nodeId).toBe('n1');
    expect(err.componentId).toBe('core.data-mapper');
    expect(err.field).toContain('targetPath');
    expect(err.message).toContain('forbidden');
  });

  // A flow that ran before may hold such an entry, and then no change of it can be saved: say which one it is.
  it.each([
    [
      'a template',
      {
        dynamicFields: [
          {
            id: 'd1',
            name: 'Total',
            scope: '$',
            outputType: 'string',
            kind: 'template',
            template: {
              tokens: [
                { kind: 'literal', value: 'x' },
                { kind: 'fieldRef', path: '$dynamic.a.b' },
              ],
            },
          },
        ],
      },
      'dynamicFields.0.template.tokens.1.path',
      '(dynamic field "Total"; found: "$dynamic.a.b")',
    ],
    [
      'the prompt of a field',
      { dynamicFields: [{ id: 'd1', name: 'Total', scope: '$', outputType: 'string', kind: 'llm', llm: { prompt: 'p', bindings: ['$.a', '$dynamic.a.b', '$.a b'] } }] },
      'dynamicFields.0.llm.bindings',
      '(dynamic field "Total"; found: "$dynamic.a.b", "$.a b")',
    ],
    ['the AI mode', { mode: 'ai', ai: { prompt: 'p', bindings: ['$.a', '$dynamic.a'] } }, 'ai.bindings', '(found: "$dynamic.a")'],
    ['a mapping', { mappings: [{ id: 'm1', scope: '$', sourcePath: '$.a b', targetPath: '$.b', transforms: [] }] }, 'mappings.0.sourcePath', '(found: "$.a b")'],
  ])('names the step, the field and the entry of %s that a run cannot read', async (_, change, field, found) => {
    const g = emptyGraph();
    g.nodes = [dataMapperNode('n1', { ...validConfig, ...change })];
    const errs = await new FlowGraphValidator([DATA_MAPPER_MANIFEST]).validate(g, ORG, buildEntityManager([]));
    expect(errs).toEqual([expect.objectContaining({ code: 'INVALID_COMPONENT_CONFIG', nodeId: 'n1', field, message: expect.stringContaining(found) as string })]);
  });

  it('rejects a Data Mapper node with missing required config field', async () => {
    const v = new FlowGraphValidator([DATA_MAPPER_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [
      dataMapperNode('n1', {
        source: { kind: 'json' },
        target: { kind: 'json' },
        outputMode: 'single',
        errorMode: 'fail',
        cacheMode: 'byHash',
      }),
    ];

    const errs = await v.validate(g, ORG, buildEntityManager([]));
    const configErrs = errs.filter((e) => e.code === 'INVALID_COMPONENT_CONFIG');
    expect(configErrs.length).toBeGreaterThan(0);
  });

  it('skips component-config validation for nodes whose componentId has no registered config class', async () => {
    const v = new FlowGraphValidator([FULL_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [node('n1', 'test.full', { sReq: 'present' })];

    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code === 'INVALID_COMPONENT_CONFIG')).toEqual([]);
  });

  it('reports the mapping array index in the error field for the OFFENDING mapping', async () => {
    const v = new FlowGraphValidator([DATA_MAPPER_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [
      dataMapperNode('n1', {
        ...validConfig,
        mappings: [
          { id: 'm1', scope: '$', sourcePath: '$.a', targetPath: '$.b', transforms: [] },
          { id: 'm2', scope: '$', sourcePath: '$.c', targetPath: '$.__proto__.bad', transforms: [] },
        ],
      }),
    ];

    const errs = await v.validate(g, ORG, buildEntityManager([]));
    const configErrs = errs.filter((e) => e.code === 'INVALID_COMPONENT_CONFIG');
    expect(configErrs).toHaveLength(1);
    const err = configErrs[0];
    expect(err.field).toMatch(/mappings\.1\.targetPath|mappings\[1\].targetPath/);
  });

  it('does not flag the per-node `config` key as UNKNOWN_INPUT for any component', async () => {
    // Regression: validateInputValues used to only exempt `componentId`,
    // so any node with `config` (used by per-component config validation)
    // got a spurious UNKNOWN_INPUT error.
    const v = new FlowGraphValidator([DATA_MAPPER_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [dataMapperNode('n1', validConfig)];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code === 'UNKNOWN_INPUT' && e.inputName === 'config')).toEqual([]);
  });
});

// ─── Per-input handle compatibility (spec 2026-05-08, plan §3.4) ──────────

describe('FlowGraphValidator — per-input handle compatibility (spec §3.4)', () => {
  const baseManifest = (componentId: string, opts: Pick<ComponentManifestDTO, 'inputs' | 'outputs'>): ComponentManifestDTO => ({
    componentId,
    vendor: componentId,
    name: componentId,
    displayName: componentId,
    description: '',
    icon: 'Plug',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: opts.inputs,
    outputs: opts.outputs,
  });

  const buildGraph = (sourceHandle: string, targetHandle: string): FlowGraph => ({
    nodes: [
      { id: 'a', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'producer' } },
      { id: 'b', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'consumer' } },
    ],
    edges: [{ id: 'e', source: 'a', target: 'b', sourceHandle, targetHandle }],
    viewport: { x: 0, y: 0, zoom: 1 },
  });

  it('accepts an edge from DATA output into a STRING input', async () => {
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'DATA', name: 'out', displayName: 'Out' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.STRING, name: 'in', displayName: 'In' }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('out', 'in'), ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });

  it('rejects an edge from HANDLE output with incompatible handleType into a STRING input', async () => {
    // 'LlmClient' is an opaque domain handle — not in STRING input's effective
    // accepts list. After the per-input-handle-override expansion, this surfaces
    // as HANDLE_TYPE_MISMATCH (informative) rather than the old blanket
    // INPUT_TYPE_INCOMPATIBLE. A compatible handleType (e.g. 'json') would be
    // accepted and runtime-coerced to string via JSON.stringify.
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.STRING, name: 'in', displayName: 'In' }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('llm', 'in'), ORG, buildEntityManager([]));
    expect(errs).toEqual([expect.objectContaining({ code: 'HANDLE_TYPE_MISMATCH', edgeId: 'e' })]);
  });

  it('accepts an edge from json HANDLE output into a STRING input (per-input override)', async () => {
    // Webhook.body (handleType 'json') wired into Agent.input (multilineString)
    // — the canonical use case for the per-input-handle-override pattern.
    // Runtime coerces the json value via JSON.stringify before passing to the
    // component (see runner gatherInputsForVertex).
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'HANDLE', name: 'body', displayName: 'Body', handleType: 'json' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.MULTILINE_STRING, name: 'in', displayName: 'In' }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('body', 'in'), ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });

  it('accepts an edge from DATA output into a HANDLE input that accepts json', async () => {
    // Agent.response (Output.data → defaults to handleType 'json') wired into
    // Logger.data (Input.handle accepts 'json'). Closes the second leg of the
    // per-input-handle-override pattern.
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'DATA', name: 'response', displayName: 'Response', handleType: 'json' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.HANDLE, name: 'data', displayName: 'Data', accepts: 'json' }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('response', 'data'), ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });

  it('rejects an edge into a noHandle: true input', async () => {
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'DATA', name: 'out', displayName: 'Out' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.STRING, name: 'in', displayName: 'In', noHandle: true }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('out', 'in'), ORG, buildEntityManager([]));
    expect(errs).toEqual([expect.objectContaining({ code: 'INPUT_TYPE_INCOMPATIBLE', edgeId: 'e' })]);
  });

  it('rejects an edge into a SECRET input', async () => {
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'DATA', name: 'out', displayName: 'Out' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.SECRET, name: 'apiKey', displayName: 'API Key' }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('out', 'apiKey'), ORG, buildEntityManager([]));
    expect(errs).toEqual([expect.objectContaining({ code: 'INPUT_TYPE_INCOMPATIBLE', edgeId: 'e' })]);
  });

  it('preserves typed-handle compatibility (existing rule)', async () => {
    const producer = baseManifest('producer', {
      inputs: [],
      outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }],
    });
    const consumer = baseManifest('consumer', {
      inputs: [{ type: InputTypeENUM.HANDLE, name: 'llm', displayName: 'LLM', accepts: 'LlmClient' }],
      outputs: [],
    });
    const v = new FlowGraphValidator([producer, consumer]);
    const errs = await v.validate(buildGraph('llm', 'llm'), ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });
});

// ─── Dynamic-handle carve-out (flow-as-MCP-tool, spec 2026-07-13) ─────────
// FlowInputTrigger exposes one dynamic OUTPUT handle per caller-declared MCP
// tool argument, and FlowReturn exposes one dynamic INPUT handle per declared
// return field — neither exists in the component's static manifest, so
// validateEdges() carves them out of the normal out/inp lookup to avoid a
// spurious UNKNOWN_*_HANDLE. That carve-out must never let an edge reach a
// SECRET/SECRET_FILE or noHandle input on the OTHER (non-dynamic) side.
describe('FlowGraphValidator — dynamic-handle carve-out (flow-as-MCP-tool)', () => {
  const FLOW_INPUT_TRIGGER_MANIFEST: ComponentManifestDTO = {
    componentId: 'generic.flow_input_trigger',
    vendor: 'generic',
    name: 'flow_input_trigger',
    displayName: 'Flow Input',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.TRIGGER,
    kind: ComponentKindENUM.TRIGGER,
    version: 1,
    changelog: [],
    inputs: [
      { type: InputTypeENUM.DATA, name: '__inputs', displayName: '__inputs', noHandle: true },
      { type: InputTypeENUM.DATA, name: '__outputs', displayName: '__outputs', noHandle: true },
    ],
    outputs: [],
  };

  const FLOW_RETURN_MANIFEST: ComponentManifestDTO = {
    componentId: 'core.flow_return',
    vendor: 'core',
    name: 'flow_return',
    displayName: 'Flow Return',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.LOGIC,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [{ type: InputTypeENUM.DATA, name: '__fields', displayName: '__fields', noHandle: true }],
    outputs: [],
  };

  // Mirrors FlowIoFieldDTO (shared-dto runs/flowInterface.dto.ts) — the shape
  // of one caller-declared entry in __inputs/__outputs/__fields.
  const dynamicField = (name: string) => ({ name, type: FlowIoTypeENUM.STRING, required: false });

  const triggerNode = (id: string, fieldName: string): FlowGraph['nodes'][number] => ({
    id,
    type: COMPONENT_NODE_TYPE,
    position: { x: 0, y: 0 },
    data: { componentId: 'generic.flow_input_trigger', __inputs: [dynamicField(fieldName)], __outputs: [] },
  });

  const returnNode = (id: string, fieldName: string): FlowGraph['nodes'][number] => ({
    id,
    type: COMPONENT_NODE_TYPE,
    position: { x: 0, y: 0 },
    data: { componentId: 'core.flow_return', __fields: [dynamicField(fieldName)] },
  });

  it('rejects an edge from a dynamic FlowInputTrigger output into a SECRET input', async () => {
    const consumer: ComponentManifestDTO = {
      componentId: 'test.secretConsumer',
      vendor: 'test',
      name: 'secretConsumer',
      displayName: 'Secret Consumer',
      description: '',
      icon: '',
      category: ComponentCategoryENUM.CONNECTOR,
      kind: ComponentKindENUM.ACTION,
      version: 1,
      changelog: [],
      inputs: [{ type: InputTypeENUM.SECRET, name: 'apiKey', displayName: 'API Key' }],
      outputs: [],
    };
    const v = new FlowGraphValidator([FLOW_INPUT_TRIGGER_MANIFEST, consumer]);
    const g = emptyGraph();
    g.nodes = [triggerNode('trig', 'callerArg'), node('c', 'test.secretConsumer')];
    g.edges = [{ id: 'e', source: 'trig', target: 'c', sourceHandle: 'callerArg', targetHandle: 'apiKey' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'INPUT_TYPE_INCOMPATIBLE', edgeId: 'e' }));
  });

  it('rejects an edge from a dynamic FlowInputTrigger output into a noHandle: true input', async () => {
    const consumer: ComponentManifestDTO = {
      componentId: 'test.noHandleConsumer',
      vendor: 'test',
      name: 'noHandleConsumer',
      displayName: 'NoHandle Consumer',
      description: '',
      icon: '',
      category: ComponentCategoryENUM.CONNECTOR,
      kind: ComponentKindENUM.ACTION,
      version: 1,
      changelog: [],
      inputs: [{ type: InputTypeENUM.STRING, name: 'locked', displayName: 'Locked', noHandle: true }],
      outputs: [],
    };
    const v = new FlowGraphValidator([FLOW_INPUT_TRIGGER_MANIFEST, consumer]);
    const g = emptyGraph();
    g.nodes = [triggerNode('trig', 'callerArg'), node('c', 'test.noHandleConsumer')];
    g.edges = [{ id: 'e', source: 'trig', target: 'c', sourceHandle: 'callerArg', targetHandle: 'locked' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'INPUT_TYPE_INCOMPATIBLE', edgeId: 'e' }));
  });

  // svc-924-04: the caller of the flow would choose the connection, and a static output is refused here too.
  it.each([
    ['blank', {}],
    ['filled', { conn: '11111111-1111-4111-8111-111111111111' }],
  ])('rejects an edge from a dynamic FlowInputTrigger output into a connection input that is %s', (_name, data) => {
    const consumer = {
      ...FLOW_RETURN_MANIFEST,
      componentId: 'test.connected',
      inputs: [{ type: InputTypeENUM.CONNECTOR_INSTANCE, name: 'conn', displayName: 'Connection', vendor: 'slack', required: true }],
    } as unknown as ComponentManifestDTO;
    const v = new FlowGraphValidator([FLOW_INPUT_TRIGGER_MANIFEST, consumer]);
    const g = emptyGraph();
    const step = node('c', 'test.connected');
    g.nodes = [triggerNode('trig', 'callerArg'), { ...step, data: { ...step.data, ...data } }];
    g.edges = [{ id: 'e', source: 'trig', target: 'c', sourceHandle: 'callerArg', targetHandle: 'conn' }];
    expect(v.validateStructure(g)).toEqual([{ code: 'HANDLE_TYPE_MISMATCH', edgeId: 'e', sourceHandleType: 'json', targetAccepts: [] }]);
  });

  it('regression: dynamic FlowInputTrigger output into a normal (non-secret, non-noHandle) input remains valid', async () => {
    const consumer: ComponentManifestDTO = {
      componentId: 'test.normalConsumer',
      vendor: 'test',
      name: 'normalConsumer',
      displayName: 'Normal Consumer',
      description: '',
      icon: '',
      category: ComponentCategoryENUM.CONNECTOR,
      kind: ComponentKindENUM.ACTION,
      version: 1,
      changelog: [],
      inputs: [{ type: InputTypeENUM.STRING, name: 'greeting', displayName: 'Greeting' }],
      outputs: [],
    };
    const v = new FlowGraphValidator([FLOW_INPUT_TRIGGER_MANIFEST, consumer]);
    const g = emptyGraph();
    g.nodes = [triggerNode('trig', 'callerArg'), node('c', 'test.normalConsumer')];
    g.edges = [{ id: 'e', source: 'trig', target: 'c', sourceHandle: 'callerArg', targetHandle: 'greeting' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });

  it('regression: any output wired into a dynamic FlowReturn target remains valid', async () => {
    const producer: ComponentManifestDTO = {
      componentId: 'test.resultProducer',
      vendor: 'test',
      name: 'resultProducer',
      displayName: 'Result Producer',
      description: '',
      icon: '',
      category: ComponentCategoryENUM.CONNECTOR,
      kind: ComponentKindENUM.ACTION,
      version: 1,
      changelog: [],
      inputs: [],
      outputs: [{ type: 'DATA', name: 'result', displayName: 'Result' }],
    };
    const v = new FlowGraphValidator([producer, FLOW_RETURN_MANIFEST]);
    const g = emptyGraph();
    g.nodes = [node('p', 'test.resultProducer'), returnNode('ret', 'output1')];
    g.edges = [{ id: 'e', source: 'p', target: 'ret', sourceHandle: 'result', targetHandle: 'output1' }];
    const errs = await v.validate(g, ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });
});

describe('FlowGraphValidator — split passes', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('validateStructure returns only structural codes for a mixed-error graph', () => {
    const g: FlowGraph = {
      nodes: [node('n1', 'test.full', {})],
      edges: [{ id: 'e1', source: 'missing', target: 'n1', sourceHandle: 'out', targetHandle: 'hand' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = v.validateStructure(g);
    expect(errs.find((e) => e.code === 'EDGE_DANGLING_SOURCE')).toBeDefined();
    expect(errs.find((e) => e.code === 'MISSING_REQUIRED_INPUT')).toBeUndefined();
    expect(errs.find((e) => e.code === 'INVALID_TYPE')).toBeUndefined();
    expect(errs.find((e) => e.code === 'SECRET_REF_NOT_FOUND')).toBeUndefined();
  });

  it('validateCompleteness returns only completeness codes for the same graph', async () => {
    const g: FlowGraph = {
      nodes: [node('n1', 'test.full', {})],
      edges: [{ id: 'e1', source: 'missing', target: 'n1', sourceHandle: 'out', targetHandle: 'hand' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual({ code: 'MISSING_REQUIRED_INPUT', nodeId: 'n1', inputName: 'sReq' });
    expect(errs.find((e) => e.code === 'EDGE_DANGLING_SOURCE')).toBeUndefined();
    expect(errs.find((e) => e.code === 'UNKNOWN_COMPONENT_ID')).toBeUndefined();
  });

  it('validate() returns the union of structure + completeness (structure first)', async () => {
    const g: FlowGraph = {
      nodes: [node('n1', 'test.full', {})],
      edges: [{ id: 'e1', source: 'missing', target: 'n1', sourceHandle: 'out', targetHandle: 'hand' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const all = await v.validate(g, ORG, buildEntityManager([]));
    const structIdx = all.findIndex((e) => e.code === 'EDGE_DANGLING_SOURCE');
    const compIdx = all.findIndex((e) => e.code === 'MISSING_REQUIRED_INPUT');
    expect(structIdx).toBeGreaterThanOrEqual(0);
    expect(compIdx).toBeGreaterThan(structIdx);
  });

  it('UNKNOWN_INPUT (stray key) is structural', () => {
    const g: FlowGraph = {
      nodes: [node('n1', 'test.full', { sReq: 'ok', strayKey: 'whoops' })],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = v.validateStructure(g);
    expect(errs).toContainEqual({ code: 'UNKNOWN_INPUT', nodeId: 'n1', inputName: 'strayKey' });
  });

  it('UNKNOWN_COMPONENT_ID is structural', () => {
    const g: FlowGraph = {
      nodes: [node('n1', 'no.such.component', {})],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = v.validateStructure(g);
    expect(errs).toContainEqual({ code: 'UNKNOWN_COMPONENT_ID', nodeId: 'n1', componentId: 'no.such.component' });
  });

  it('SECRET_REF_NOT_FOUND is completeness', async () => {
    const g: FlowGraph = {
      nodes: [node('n1', 'test.full', { sReq: 'ok', sec: 'dead-secret-id' })],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const structErrs = v.validateStructure(g);
    expect(structErrs.find((e) => e.code === 'SECRET_REF_NOT_FOUND')).toBeUndefined();
    const compErrs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(compErrs).toContainEqual(expect.objectContaining({ code: 'SECRET_REF_NOT_FOUND', nodeId: 'n1', inputName: 'sec' }));
  });
});

// ─── errorPolicy validation (P1 engine error features) ────────────────────

describe('errorPolicy validation (P1)', () => {
  // PRODUCER has no declared inputs — isolates each case to errorPolicy alone,
  // with no risk of MISSING_REQUIRED_INPUT/UNKNOWN_INPUT noise from unrelated fields.
  const v = new FlowGraphValidator(MANIFESTS);

  it('accepts a node with a well-formed errorPolicy', () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.producer', { errorPolicy: { retryOnFail: true, maxTries: 3, waitBetweenTriesMs: 500, onError: 'continue' } })];
    const errs = v.validateStructure(g);
    // Full-equality: also guards against errorPolicy being mistakenly flagged
    // as UNKNOWN_INPUT (it's per-vertex metadata, not a manifest input).
    expect(errs).toEqual([]);
  });

  it('accepts a node with no errorPolicy (back-compat)', () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.producer')];
    const errs = v.validateStructure(g);
    expect(errs).toEqual([]);
  });

  it('rejects non-object errorPolicy', () => {
    const g = emptyGraph();
    g.nodes = [node('n', 'test.producer', { errorPolicy: 'always' })];
    const errs = v.validateStructure(g);
    expect(errs).toEqual([{ code: 'INVALID_ERROR_POLICY', nodeId: 'n', detail: 'errorPolicy must be an object' }]);
  });

  it('rejects wrong-typed fields and unknown onError values', () => {
    const retryOnFailCase = emptyGraph();
    retryOnFailCase.nodes = [node('n', 'test.producer', { errorPolicy: { retryOnFail: 'yes' } })];
    expect(v.validateStructure(retryOnFailCase)).toContainEqual({ code: 'INVALID_ERROR_POLICY', nodeId: 'n', detail: 'retryOnFail must be a boolean' });

    const onErrorCase = emptyGraph();
    onErrorCase.nodes = [node('n', 'test.producer', { errorPolicy: { onError: 'explode' } })];
    expect(v.validateStructure(onErrorCase)).toContainEqual({ code: 'INVALID_ERROR_POLICY', nodeId: 'n', detail: "onError must be 'stop' or 'continue'" });

    const maxTriesCase = emptyGraph();
    maxTriesCase.nodes = [node('n', 'test.producer', { errorPolicy: { maxTries: 'three' } })];
    expect(v.validateStructure(maxTriesCase)).toContainEqual({ code: 'INVALID_ERROR_POLICY', nodeId: 'n', detail: 'maxTries must be a number' });
  });

  it('does NOT reject out-of-range numbers (engine clamps)', () => {
    // maxTries: 99 is out of the engine's 2-5 range, but svc only checks
    // structure/type — the ENGINE clamps at run time (VertexErrorPolicyDTO doc).
    const g = emptyGraph();
    g.nodes = [node('n', 'test.producer', { errorPolicy: { maxTries: 99 } })];
    const errs = v.validateStructure(g);
    expect(errs).toEqual([]);
  });
});

// ─── Template validation (field-selector & template-expressions spec) ─────────

describe('FlowGraphValidator — template validation', () => {
  // Manifests for template tests: upstream producer with known outputs, consumer with string/data inputs
  const UPSTREAM_MANIFEST: ComponentManifestDTO = {
    componentId: 'test.upstream',
    vendor: 'test',
    name: 'upstream',
    displayName: 'Upstream',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [],
    outputs: [
      { type: 'HANDLE', name: 'result', displayName: 'Result', handleType: 'json' },
      { type: 'HANDLE', name: 'message', displayName: 'Message', handleType: 'string' },
    ],
  };

  const CONSUMER_MANIFEST: ComponentManifestDTO = {
    componentId: 'test.consumer',
    vendor: 'test',
    name: 'consumer',
    displayName: 'Consumer',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [
      { type: InputTypeENUM.STRING, name: 'strInput', displayName: 'Str', required: true },
      { type: InputTypeENUM.MULTILINE_STRING, name: 'mlsInput', displayName: 'MLS' },
      { type: InputTypeENUM.DATA, name: 'dataInput', displayName: 'Data' },
      { type: InputTypeENUM.SECRET, name: 'secretInput', displayName: 'Secret' },
      // BUG-QA-2: inputs that own their own {{…}} dialect (Handlebars in
      // core.template-render, {{key}} in core.logger) and opt out of the
      // flow-level node-ref grammar.
      { type: InputTypeENUM.STRING, name: 'ownBracesStr', displayName: 'Own Braces', templateExpressions: false },
      { type: InputTypeENUM.MULTILINE_STRING, name: 'ownBracesMls', displayName: 'Own Braces MLS', templateExpressions: false },
    ],
    outputs: [],
  };

  // A second consumer that has no manifest outputs known (for loose/unknown output test)
  const UPSTREAM_NO_OUTPUTS: ComponentManifestDTO = {
    componentId: 'test.upstream-no-outputs',
    vendor: 'test',
    name: 'upstream-no-outputs',
    displayName: 'Upstream No Outputs',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [],
    outputs: [],
  };

  const TEMPLATE_MANIFESTS = [UPSTREAM_MANIFEST, CONSUMER_MANIFEST, UPSTREAM_NO_OUTPUTS];
  const v = new FlowGraphValidator(TEMPLATE_MANIFESTS);

  // Helper: upstream node → consumer node with a directed edge from up to con
  // (so BFS from 'up' can reach 'con', making 'up' a valid upstream reference)
  const upstreamThenConsumer = (consumerData: Record<string, unknown>): FlowGraph => ({
    nodes: [
      { id: 'up', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.upstream' } },
      { id: 'con', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'test.consumer', ...consumerData } },
    ],
    // Edge from upstream to consumer so BFS from 'up' can reach 'con'
    edges: [{ id: 'e_up_con', source: 'up', target: 'con', sourceHandle: 'result', targetHandle: 'strInput' }],
    viewport: { x: 0, y: 0, zoom: 1 },
  });

  it('valid template referencing an upstream node produces no template errors', async () => {
    const g = upstreamThenConsumer({ strInput: '{{up.result}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const templateErrs = errs.filter((e) => e.code === 'TEMPLATE_PARSE_ERROR' || e.code === 'TEMPLATE_UNKNOWN_NODE_REF' || e.code === 'TEMPLATE_UNREACHABLE_NODE' || e.code === 'TEMPLATE_UNKNOWN_PATH');
    expect(templateErrs).toEqual([]);
  });

  it('parse error {{foo..bar}} -> TEMPLATE_PARSE_ERROR', async () => {
    const g = upstreamThenConsumer({ strInput: '{{foo..bar}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_PARSE_ERROR', nodeId: 'con', inputName: 'strInput' }));
  });

  it('unknown node ID in template -> TEMPLATE_UNKNOWN_NODE_REF', async () => {
    const g = upstreamThenConsumer({ strInput: '{{ghost.result}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: 'con', inputName: 'strInput' }));
  });

  it('forward-referenced (non-upstream) node -> TEMPLATE_UNREACHABLE_NODE', async () => {
    // 'con' references 'downstream' which is actually downstream of 'con', not upstream
    // The edge goes con → downstream, so BFS from 'downstream' cannot reach 'con'
    const g: FlowGraph = {
      nodes: [
        { id: 'up', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.upstream' } },
        { id: 'con', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'test.consumer', strInput: '{{downstream.result}}' } },
        { id: 'downstream', type: COMPONENT_NODE_TYPE, position: { x: 200, y: 0 }, data: { componentId: 'test.upstream' } },
      ],
      // con → downstream (so 'downstream' is a successor, not a predecessor of 'con')
      edges: [{ id: 'e1', source: 'con', target: 'downstream', sourceHandle: 'result', targetHandle: 'strInput' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    // 'downstream' cannot reach 'con' via BFS → UNREACHABLE
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNREACHABLE_NODE', nodeId: 'con', inputName: 'strInput' }));
  });

  it('first path step does not match any output name -> TEMPLATE_UNKNOWN_PATH', async () => {
    const g = upstreamThenConsumer({ strInput: '{{up.nonexistent}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_PATH', nodeId: 'con', inputName: 'strInput' }));
  });

  it('upstream with no manifest outputs: unknown first step is deferred to runtime (no error)', async () => {
    const g: FlowGraph = {
      nodes: [
        { id: 'up2', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.upstream-no-outputs' } },
        { id: 'con', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'test.consumer', strInput: '{{up2.anything}}' } },
      ],
      edges: [{ id: 'e1', source: 'up2', target: 'con', sourceHandle: 'out', targetHandle: 'strInput' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const pathErrs = errs.filter((e) => e.code === 'TEMPLATE_UNKNOWN_PATH' && 'nodeId' in e && e.nodeId === 'con');
    expect(pathErrs).toEqual([]);
  });

  it.each(['Order {{up.result}} is ready', '<a>{{up.result}}</a>', '{"name": "{{up.result}}"}', '{"n": {{up.result}}}'])('text around an expression in a DATA input is allowed: %s (runner-161-02)', async (dataInput) => {
    const errs = await v.validateCompleteness(upstreamThenConsumer({ dataInput }), ORG, buildEntityManager([]));
    expect(errs.filter((e) => 'inputName' in e && e.inputName === 'dataInput')).toEqual([]);
  });

  it('an unknown step in text in a DATA input is still reported', async () => {
    const errs = await v.validateCompleteness(upstreamThenConsumer({ dataInput: 'Order {{nobody.result}}' }), ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_NODE_REF', inputName: 'dataInput' }));
  });

  it('DATA input in whole-value mode (single ref only) has nothing to report (svc-059-03)', async () => {
    const errs = await v.validateCompleteness(upstreamThenConsumer({ dataInput: '{{up.result}}' }), ORG, buildEntityManager([]));
    expect(errs).toEqual([]);
  });

  // The rule itself is readJsonTemplate of shared-dto, the same as the engine's.
  it.each([
    ['a missing comma', '{"a": {{up.result}} "b": 1}'],
    ['a bracket that is never closed', '[{{up.result}}, 1'],
    ['one bad line of NDJSON', '{"a": {{up.result}}}\n{"b" 1}'],
  ])('refuses JSON around a variable with %s at publish, and lets a draft have it', async (_name, dataInput) => {
    const g = upstreamThenConsumer({ dataInput });
    expect(await v.validateCompleteness(g, ORG, buildEntityManager([]))).toEqual([{ code: 'TEMPLATE_DATA_JSON_INVALID', nodeId: 'con', inputName: 'dataInput', message: expect.any(String) as string }]);
    expect(v.validateStructure(g)).toEqual([]);
  });

  it.each(['[INFO] {{up.result}}', '[{{up.result}}](https://example.com)', '[section]\nkey={{up.result}}', '{"a": {{up.result}}, "b": "x {{up.result}}"}', '{"a": {{up.result}}}\n{"b": 1}', ' {{up.result}} '])(
    'takes %s around a variable',
    async (dataInput) => {
      expect(await v.validateCompleteness(upstreamThenConsumer({ dataInput }), ORG, buildEntityManager([]))).toEqual([]);
    },
  );

  it('text that is wrong as JSON is fine in a text input', async () => {
    expect(await v.validateCompleteness(upstreamThenConsumer({ strInput: '{"a": {{up.result}} "b": 1}' }), ORG, buildEntityManager([]))).toEqual([]);
  });

  it('DATA whole-value ref whose braces enclose a "}" -> no spurious TEMPLATE_DATA_JSON_INVALID', async () => {
    // The parser's readStringLiteral permits `}` inside a quoted filter arg, so
    // `default('{}')` is a parse-valid whole-value ref. The old naive `[^}]*`
    // whole-value/placeholder regex mis-split it, leaving raw template text in
    // the JSON.parse probe → spurious TEMPLATE_DATA_JSON_INVALID at publish.
    const g = upstreamThenConsumer({ dataInput: "{{ up.result | default('{}') }}" });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code === 'TEMPLATE_DATA_JSON_INVALID')).toEqual([]);
  });

  it('DATA embedded ref whose braces enclose a "}" is substituted correctly -> no spurious TEMPLATE_DATA_JSON_INVALID', async () => {
    // Embedded mode: the ref sits inside a JSON object literal. Correct span
    // detection substitutes the whole `{{…}}` for a placeholder, yielding
    // `{"k": "__TPLREF__"}` — valid JSON.
    const g = upstreamThenConsumer({ dataInput: '{"k": {{ up.result | default(\'{}\') }}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code === 'TEMPLATE_DATA_JSON_INVALID')).toEqual([]);
  });

  it('template inside SECRET input -> no template validation (skip)', async () => {
    const g = upstreamThenConsumer({ strInput: 'ok', secretInput: '{{up.result}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const templateErrs = errs.filter((e) => e.code === 'TEMPLATE_PARSE_ERROR' || e.code === 'TEMPLATE_UNKNOWN_NODE_REF' || e.code === 'TEMPLATE_UNREACHABLE_NODE' || e.code === 'TEMPLATE_UNKNOWN_PATH');
    expect(templateErrs).toEqual([]);
  });

  it('template in STRING input that also has an incoming edge still validates template syntax', async () => {
    // Even if the input has an edge (which wins at runtime), save-time still catches parse errors
    const g: FlowGraph = {
      nodes: [
        { id: 'up', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.upstream' } },
        { id: 'con', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'test.consumer', strInput: '{{foo..bad}}' } },
      ],
      edges: [{ id: 'e1', source: 'up', target: 'con', sourceHandle: 'result', targetHandle: 'strInput' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_PARSE_ERROR', nodeId: 'con', inputName: 'strInput' }));
  });

  it('string value with no {{ }} is skipped (no template errors)', async () => {
    const g = upstreamThenConsumer({ strInput: 'plain text value' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const templateErrs = errs.filter((e) => e.code === 'TEMPLATE_PARSE_ERROR' || e.code === 'TEMPLATE_UNKNOWN_NODE_REF' || e.code === 'TEMPLATE_UNREACHABLE_NODE' || e.code === 'TEMPLATE_UNKNOWN_PATH' || e.code === 'TEMPLATE_DATA_JSON_INVALID');
    expect(templateErrs).toEqual([]);
  });

  // ── BUG-QA-2: templateExpressions:false opt-out ────────────────────────────
  // Publish must accept the component's OWN brace syntax on a flagged input,
  // and must keep rejecting the identical text on an unflagged one.

  const TEMPLATE_CODES = ['TEMPLATE_PARSE_ERROR', 'TEMPLATE_UNKNOWN_NODE_REF', 'TEMPLATE_UNREACHABLE_NODE', 'TEMPLATE_UNKNOWN_PATH', 'TEMPLATE_DATA_JSON_INVALID'];
  const templateErrorsOf = (errs: ValidationError[]) => errs.filter((e) => TEMPLATE_CODES.includes(e.code));

  it('Handlebars in a templateExpressions:false STRING input produces no template errors', async () => {
    const g = upstreamThenConsumer({ ownBracesStr: 'Hello {{name}}, you have {{#if x}}mail{{/if}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(templateErrorsOf(errs)).toEqual([]);
  });

  it('Handlebars in a templateExpressions:false MULTILINE_STRING input produces no template errors', async () => {
    const g = upstreamThenConsumer({ ownBracesMls: '{{#each rows}}{{> row}}{{/each}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(templateErrorsOf(errs)).toEqual([]);
  });

  it('a flagged input skips even text the parser cannot parse at all', async () => {
    // The opt-out short-circuits before parseTemplate, so a Handlebars
    // construct that is not valid node-ref syntax never reaches the parser.
    const g = upstreamThenConsumer({ ownBracesStr: '{{foo..bar}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(templateErrorsOf(errs)).toEqual([]);
  });

  it('NEGATIVE CONTROL: a bare {{name}} in an UNFLAGGED input still fails TEMPLATE_UNKNOWN_NODE_REF', async () => {
    // The exact QA repro: Template Render's documented `{{name}}` 422'd here.
    const g = upstreamThenConsumer({ strInput: 'Hello {{name}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: 'con', inputName: 'strInput', referencedNodeId: 'name' }));
  });

  it('NEGATIVE CONTROL: a Handlebars block in an UNFLAGGED input still fails TEMPLATE_PARSE_ERROR', async () => {
    const g = upstreamThenConsumer({ strInput: 'Hello {{name}}, you have {{#if x}}mail{{/if}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_PARSE_ERROR', nodeId: 'con', inputName: 'strInput' }));
  });

  it('NEGATIVE CONTROL: a flagged input does not disable validation for its siblings', async () => {
    const g = upstreamThenConsumer({ ownBracesStr: 'Hello {{name}}', mlsInput: '{{ghost.result}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: 'con', inputName: 'mlsInput', referencedNodeId: 'ghost' }));
    expect(templateErrorsOf(errs).filter((e) => 'inputName' in e && e.inputName === 'ownBracesStr')).toEqual([]);
  });

  it('a flagged input still resolves nothing — an upstream ref in it is left literal, not an error', async () => {
    // Pairs with the runner-side executor test: publish accepts it, and the
    // engine hands the literal to the component rather than substituting.
    const g = upstreamThenConsumer({ ownBracesStr: '{{up.result}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(templateErrorsOf(errs)).toEqual([]);
  });
});

// ─── $loop virtual variable validation ────────────────────────────────────────

describe('FlowGraphValidator — validateTemplates — $loop virtual variable', () => {
  // Loop manifest: core.loop — inputs match the actual Loop component
  const LOOP_MANIFEST: ComponentManifestDTO = {
    componentId: 'core.loop',
    vendor: 'core',
    name: 'loop',
    displayName: 'Loop',
    description: '',
    icon: 'repeat',
    category: ComponentCategoryENUM.LOGIC,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [
      { type: InputTypeENUM.HANDLE, name: 'items', displayName: 'Items', accepts: 'json' },
      { type: InputTypeENUM.STRING, name: 'itemsPath', displayName: 'Items Path' },
      { type: InputTypeENUM.INTEGER, name: 'concurrency', displayName: 'Concurrency' },
      { type: InputTypeENUM.DROPDOWN, name: 'errorMode', displayName: 'Error Mode', options: ['fail-fast', 'continue'] },
      { type: InputTypeENUM.STRING, name: 'endVertexId', displayName: 'End Vertex Id' },
    ],
    outputs: [
      { type: 'HANDLE', name: 'item', displayName: 'Item', handleType: 'json' },
      { type: 'HANDLE', name: 'done', displayName: 'Done', handleType: 'json' },
    ],
  };

  // LoopEnd manifest: core.loop-end
  const LOOP_END_MANIFEST: ComponentManifestDTO = {
    componentId: 'core.loop-end',
    vendor: 'core',
    name: 'loop-end',
    displayName: 'Loop End',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.LOGIC,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [{ type: InputTypeENUM.HANDLE, name: 'bodyResult', displayName: 'Body Result', accepts: 'json' }],
    outputs: [],
  };

  // Body component with a single STRING input that can hold $loop templates
  const BODY_MANIFEST: ComponentManifestDTO = {
    componentId: 'test.body-component',
    vendor: 'test',
    name: 'body-component',
    displayName: 'Body Component',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [{ type: InputTypeENUM.STRING, name: 'strInput', displayName: 'Str Input' }],
    outputs: [{ type: 'HANDLE', name: 'result', displayName: 'Result', handleType: 'json' }],
  };

  const LOOP_MANIFESTS = [LOOP_MANIFEST, LOOP_END_MANIFEST, BODY_MANIFEST];
  const v = new FlowGraphValidator(LOOP_MANIFESTS);

  /**
   * Builds a simple Loop graph:
   *   loopNode(endVertexId=loopEnd) -[item]-> bodyVertex -[result]-> loopEnd
   * The edge from loopNode ensures BFS from loopNode can reach bodyVertex and loopEnd.
   */
  const singleLoopGraph = (bodyData: Record<string, unknown>): FlowGraph => ({
    nodes: [
      { id: 'loopNode', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.loop', endVertexId: 'loopEnd' } },
      { id: 'bodyVertex', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'test.body-component', ...bodyData } },
      { id: 'loopEnd', type: COMPONENT_NODE_TYPE, position: { x: 200, y: 0 }, data: { componentId: 'core.loop-end' } },
    ],
    edges: [
      { id: 'e1', source: 'loopNode', target: 'bodyVertex', sourceHandle: 'item', targetHandle: 'strInput' },
      { id: 'e2', source: 'bodyVertex', target: 'loopEnd', sourceHandle: 'result', targetHandle: 'bodyResult' },
    ],
    viewport: { x: 0, y: 0, zoom: 1 },
  });

  it('$loop.item inside loop body -> no error', async () => {
    const g = singleLoopGraph({ strInput: '{{$loop.item}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const loopErrs = errs.filter((e) => e.code === 'TEMPLATE_LOOP_REF_OUTSIDE_BODY' || e.code === 'TEMPLATE_LOOP_PARENT_OVERFLOW' || e.code === 'TEMPLATE_LOOP_UNKNOWN_FIELD');
    expect(loopErrs).toEqual([]);
  });

  it('$loop.item in a side branch of the body, such as an error handler -> no error; in a step after the loop -> an error', async () => {
    const g = singleLoopGraph({ strInput: 'x' });
    for (const [id, source, sourceHandle] of [
      ['side', 'bodyVertex', 'result'],
      ['after', 'loopNode', 'done'],
    ]) {
      g.nodes.push({ id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.body-component', strInput: '{{$loop.item}}' } });
      g.edges.push({ id, source, target: id, sourceHandle, targetHandle: 'strInput' });
    }
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toEqual([{ code: 'TEMPLATE_LOOP_REF_OUTSIDE_BODY', nodeId: 'after', inputName: 'strInput' }]);
  });

  it('$loop.item in a handler of a body step and of a step before the loop -> an error: it also runs outside', async () => {
    const g = singleLoopGraph({ strInput: 'x' });
    const step = (id: string, strInput: string) => ({ id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.body-component', strInput } });
    g.nodes.push(step('before', 'x'), step('handler', '{{$loop.item}}'));
    for (const source of ['before', 'bodyVertex']) {
      g.edges.push({ id: `${source}-failed`, source, target: 'handler', sourceHandle: '__error__', targetHandle: 'error', data: { kind: FlowEdgeKindENUM.ERROR } });
    }
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toEqual([{ code: 'TEMPLATE_LOOP_REF_OUTSIDE_BODY', nodeId: 'handler', inputName: 'strInput' }]);
  });

  it('$loop.item outside loop body -> TEMPLATE_LOOP_REF_OUTSIDE_BODY', async () => {
    // A lone vertex with no Loop in the graph
    const g: FlowGraph = {
      nodes: [{ id: 'loneVertex', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.body-component', strInput: '{{$loop.item}}' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_LOOP_REF_OUTSIDE_BODY', nodeId: 'loneVertex', inputName: 'strInput' }));
  });

  it('$loop.parent.item inside nested loop -> no error', async () => {
    // Two nested loops: outerLoop -> innerLoop -> bodyVertex -> loopEndInner -> loopEndOuter
    // bodyVertex is inside both loops (nesting depth 2), so $loop.parent.item (parentCount=1) is valid
    const g: FlowGraph = {
      nodes: [
        { id: 'outerLoop', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.loop', endVertexId: 'loopEndOuter' } },
        { id: 'innerLoop', type: COMPONENT_NODE_TYPE, position: { x: 50, y: 0 }, data: { componentId: 'core.loop', endVertexId: 'loopEndInner' } },
        { id: 'bodyVertex', type: COMPONENT_NODE_TYPE, position: { x: 100, y: 0 }, data: { componentId: 'test.body-component', strInput: '{{$loop.parent.item}}' } },
        { id: 'loopEndInner', type: COMPONENT_NODE_TYPE, position: { x: 150, y: 0 }, data: { componentId: 'core.loop-end' } },
        { id: 'loopEndOuter', type: COMPONENT_NODE_TYPE, position: { x: 200, y: 0 }, data: { componentId: 'core.loop-end' } },
      ],
      edges: [
        { id: 'e1', source: 'outerLoop', target: 'innerLoop', sourceHandle: 'item', targetHandle: 'strInput' },
        { id: 'e2', source: 'innerLoop', target: 'bodyVertex', sourceHandle: 'item', targetHandle: 'strInput' },
        { id: 'e3', source: 'bodyVertex', target: 'loopEndInner', sourceHandle: 'result', targetHandle: 'bodyResult' },
        { id: 'e4', source: 'loopEndInner', target: 'loopEndOuter', sourceHandle: 'result', targetHandle: 'bodyResult' },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const loopErrs = errs.filter((e) => e.code === 'TEMPLATE_LOOP_REF_OUTSIDE_BODY' || e.code === 'TEMPLATE_LOOP_PARENT_OVERFLOW' || e.code === 'TEMPLATE_LOOP_UNKNOWN_FIELD');
    expect(loopErrs).toEqual([]);
  });

  it('$loop.parent.item inside single loop -> TEMPLATE_LOOP_PARENT_OVERFLOW', async () => {
    // nesting depth = 1, parentCount = 1 → 1 >= 1 → overflow
    const g = singleLoopGraph({ strInput: '{{$loop.parent.item}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_LOOP_PARENT_OVERFLOW', nodeId: 'bodyVertex', inputName: 'strInput' }));
  });

  it('$loop.foo (unknown field) -> TEMPLATE_LOOP_UNKNOWN_FIELD', async () => {
    const g = singleLoopGraph({ strInput: '{{$loop.foo}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs).toContainEqual(expect.objectContaining({ code: 'TEMPLATE_LOOP_UNKNOWN_FIELD', nodeId: 'bodyVertex', inputName: 'strInput' }));
  });

  it('$loop.item.nested_field inside loop body -> no error', async () => {
    // 'item' is valid, sub-paths after it are runtime-dependent
    const g = singleLoopGraph({ strInput: '{{$loop.item.foo.bar}}' });
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    const loopErrs = errs.filter((e) => e.code === 'TEMPLATE_LOOP_REF_OUTSIDE_BODY' || e.code === 'TEMPLATE_LOOP_PARENT_OVERFLOW' || e.code === 'TEMPLATE_LOOP_UNKNOWN_FIELD');
    expect(loopErrs).toEqual([]);
  });
});

describe('FlowGraphValidator — sanitizeForTemplate', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('strips secret values from known components', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.full', { sReq: 'hello', sec: 'secret-ref-1', sfile: 'secret-ref-2' })];
    const result = v.sanitizeForTemplate(g);
    expect(result.nodes).toHaveLength(1);
    const data = result.nodes[0].data as Record<string, unknown>;
    expect(data.sReq).toBe('hello');
    expect(data.sec).toBeUndefined();
    expect(data.sfile).toBeUndefined();
  });

  it('removes nodes with unknown componentId', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.producer'), node('b', 'nonexistent.component')];
    const result = v.sanitizeForTemplate(g);
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0].id).toBe('a');
  });

  it('removes edges referencing removed nodes', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.producer'), node('b', 'nonexistent.component'), node('c', 'test.full')];
    g.edges = [
      { id: 'e1', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'hand' },
      { id: 'e2', source: 'b', target: 'c', sourceHandle: 'out', targetHandle: 'hand' },
      { id: 'e3', source: 'a', target: 'c', sourceHandle: 'out', targetHandle: 'hand' },
    ];
    const result = v.sanitizeForTemplate(g);
    expect(result.nodes).toHaveLength(2);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].id).toBe('e3');
  });

  it('passes through graphs with no stale nodes unchanged (edges array identity)', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.producer')];
    g.edges = [];
    const result = v.sanitizeForTemplate(g);
    expect(result.nodes).toHaveLength(1);
    expect(result.edges).toBe(g.edges);
  });

  it('sanitized graph passes structural validation', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.producer'), node('b', 'nonexistent.stale'), node('c', 'test.full', { sReq: 'val', sec: 'ref-1' })];
    g.edges = [
      { id: 'e1', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'x' },
      { id: 'e2', source: 'a', target: 'c', sourceHandle: 'out', targetHandle: 'hand' },
    ];
    const sanitized = v.sanitizeForTemplate(g);
    const errors = v.validateStructure(sanitized);
    expect(errors).toEqual([]);
  });

  // ── SVC-SEC-146 install backstop: a HISTORICAL template (published while the
  // publish blanker was a no-op) still carries secrets at rest. Install/clone
  // must strip the SAME server-authoritative fields publish does — not just
  // SECRET / SECRET_FILE. These would ALL leak with the old sReq/sec-only strip.

  it('blanks a CONNECTOR_INSTANCE field (dangling org-specific binding) on install', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.gated', { provider: 'anthropic', anthropicCredential: '018f4e2a-1b2c-7d3e-8f90-1a2b3c4d5e6f' })];
    const result = v.sanitizeForTemplate(g);
    const data = result.nodes[0].data as Record<string, unknown>;
    expect(data.anthropicCredential).toBeUndefined(); // CONNECTOR_INSTANCE stripped
    expect(data.provider).toBe('anthropic'); // ordinary dropdown value kept
  });

  it('blanks a plain STRING field whose value looks like a raw credential (content heuristic) on install', () => {
    const g = emptyGraph();
    // sOpt is a plain STRING input — a secret pasted into it would NOT be caught
    // by the old SECRET/SECRET_FILE-only strip. The content heuristic catches it.
    g.nodes = [node('a', 'test.full', { sReq: 'keep-me', sOpt: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })];
    const result = v.sanitizeForTemplate(g);
    const data = result.nodes[0].data as Record<string, unknown>;
    expect(data.sOpt).toBeUndefined(); // secret-shaped plaintext stripped
    expect(data.sReq).toBe('keep-me'); // ordinary string kept
  });

  it('blanks a SECRET field holding a bare secretRefId UUID on install (content-heuristic-exempt — manifest TYPE gate)', () => {
    const g = emptyGraph();
    g.nodes = [node('a', 'test.full', { sec: '018f4e2a-1b2c-7d3e-8f90-1a2b3c4d5e6f', sReq: 'ok' })];
    const result = v.sanitizeForTemplate(g);
    const data = result.nodes[0].data as Record<string, unknown>;
    expect(data.sec).toBeUndefined();
    expect(data.sReq).toBe('ok');
  });
});

// ─── Reserved `now` date/time template token (date/time token feature, Task 7) ────

describe('FlowGraphValidator — validateTemplates — reserved now token', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('accepts {{now}} without a node-ref error', async () => {
    const g = emptyGraph();
    g.nodes = [node('n1', 'test.full', { sReq: 'x', sOpt: 'report_{{now}}.csv' })];
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code === 'TEMPLATE_UNKNOWN_NODE_REF')).toEqual([]);
  });

  it('accepts {{now | date(...)}} with preset + zone', async () => {
    const g = emptyGraph();
    g.nodes = [node('n1', 'test.full', { sReq: 'x', sOpt: "{{now | date('datestamp', 'America/New_York')}}" })];
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs.filter((e) => e.code.startsWith('TEMPLATE_'))).toEqual([]);
  });

  it('rejects {{now.foo}} as a parse error', async () => {
    const g = emptyGraph();
    g.nodes = [node('n1', 'test.full', { sReq: 'x', sOpt: '{{now.foo}}' })];
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs.some((e) => e.code === 'TEMPLATE_PARSE_ERROR')).toBe(true);
  });

  it('still rejects an unknown node ref', async () => {
    const g = emptyGraph();
    g.nodes = [node('n1', 'test.full', { sReq: 'x', sOpt: '{{nosuch.value}}' })];
    const errs = await v.validateCompleteness(g, ORG, buildEntityManager([]));
    expect(errs.some((e) => e.code === 'TEMPLATE_UNKNOWN_NODE_REF')).toBe(true);
  });
});

describe('FlowGraphValidator — validateStructure — reserved node id', () => {
  const v = new FlowGraphValidator(MANIFESTS);

  it('flags a node whose id is literally "now"', () => {
    const g = emptyGraph();
    g.nodes = [node('now', 'test.producer')];
    const errs = v.validateStructure(g);
    expect(errs.some((e) => e.code === 'RESERVED_NODE_ID' && e.nodeId === 'now')).toBe(true);
  });
});

describe('FlowGraphValidator.findWarnings — steps that can never run (D26)', () => {
  // `a` is wired twice: once for its result and once for its failure.
  const REQUIRES_BOTH: ComponentManifestDTO = {
    ...PRODUCER,
    componentId: 'test.both',
    inputs: [
      { type: InputTypeENUM.HANDLE, name: 'result', displayName: 'result', accepts: 'X', required: true },
      { type: InputTypeENUM.HANDLE, name: 'failure', displayName: 'failure', accepts: 'Error', required: true },
    ],
  };
  const FAILS: ComponentManifestDTO = { ...PRODUCER, outputs: [...PRODUCER.outputs, { type: 'HANDLE', name: '__error__', displayName: 'Error', handleType: 'Error', errorPort: true }] };
  const graph = (failureFrom: string): FlowGraph => ({
    nodes: [
      ...['a', 'b'].map((id) => ({ id, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.producer', config: {} } })),
      { id: 'both', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.both', config: {} } },
    ],
    edges: [
      { id: 'e1', source: 'a', sourceHandle: 'out', target: 'both', targetHandle: 'result' },
      { id: 'e2', source: failureFrom, sourceHandle: '__error__', target: 'both', targetHandle: 'failure' },
    ],
  });
  const validator = new FlowGraphValidator([FAILS, REQUIRES_BOTH]);

  it('names a step that needs both the result and the failure of one step', () => {
    expect(validator.findWarnings(graph('a'))).toMatchObject([{ code: 'STEP_NEVER_RUNS', nodeId: 'both' }]);
  });

  it.each([
    ['needs data of two loops', 'failure', [{ code: 'STEP_NEVER_RUNS', nodeId: 'both' }]],
    ['takes one input from either of two loops', 'result', []],
  ])('a step that %s', (_name, secondInput, warnings) => {
    const g = graph('a');
    g.nodes = ['1', '2'].flatMap((n) => [
      { id: `loop${n}`, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.loop', endVertexId: `end${n}` } },
      { id: `end${n}`, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'core.loop-end' } },
      { id: `step${n}`, type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.producer', config: {} } },
    ]);
    g.nodes.push({ id: 'both', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'test.both', config: {}, failure: secondInput === 'result' ? 'x' : undefined } });
    g.edges = ['1', '2'].flatMap((n) => [
      { id: `in${n}`, source: `loop${n}`, sourceHandle: 'item', target: `step${n}`, targetHandle: 'value' },
      { id: `out${n}`, source: `step${n}`, sourceHandle: 'out', target: `end${n}`, targetHandle: 'bodyResult' },
      { id: `both${n}`, source: `step${n}`, sourceHandle: 'out', target: 'both', targetHandle: n === '1' ? 'result' : secondInput },
    ]);
    expect(validator.findWarnings(g)).toMatchObject(warnings);
  });

  it('does not refuse the flow for it', async () => {
    await expect(validator.validate(graph('a'), ORG, buildEntityManager([]))).resolves.toEqual([]);
  });

  it('says nothing when the result and the failure can arrive together', () => {
    expect(validator.findWarnings(graph('b'))).toEqual([]);
  });
});

describe('how long an artifact is kept (shared-dto-011-02)', () => {
  const manifest: ComponentManifestDTO = { ...FULL_MANIFEST, componentId: 'kineticflux.record_artifact', inputs: [{ type: InputTypeENUM.DATA, name: 'destination', displayName: 'Destination', required: true }] };
  const check = (destination: unknown) =>
    new FlowGraphValidator([manifest]).validateCompleteness({ nodes: [{ id: 'a', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: manifest.componentId, destination } }], edges: [] }, ORG, buildEntityManager([]));
  const s3 = (expirySeconds?: unknown) => ({ kind: 'S3', connectorInstanceId: 'c', bucketKey: 'k', expirySeconds });

  it.each([undefined, 1, 2_592_000, '{{form.seconds}}'])('%j is fine', async (seconds) => {
    expect(await check(s3(seconds))).toEqual([]);
  });

  it.each([7_776_000, 0, 1.5, null])('%j is refused on publish, not after the upload', async (seconds) => {
    const refused = [expect.objectContaining({ code: 'INVALID_COMPONENT_CONFIG', field: 'destination.expirySeconds' })];
    expect(await check(s3(seconds))).toEqual(refused);
    expect(await check(JSON.stringify(s3(seconds)))).toEqual(refused);
  });
});
