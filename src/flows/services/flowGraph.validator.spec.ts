import { EntityManager, FindOperator } from 'typeorm';
import {
  COMPONENT_NODE_TYPE,
  ComponentCategoryENUM,
  ComponentKindENUM,
  type ComponentManifestDTO,
  FlowGraph,
  InputTypeENUM,
  NODE_REGISTRY,
  SecretRef,
} from '@integrationbuilder/shared-dto';
import { FlowGraphValidator } from './flowGraph.validator';

const ORG = '11111111-1111-1111-1111-111111111111';

const buildEntityManager = (refs: SecretRef[]): EntityManager =>
  ({
    // Minimal mock: only `find` on SecretRef is used by the validator under test.
    find: async (
      _entity: unknown,
      opts: { where: { secretRefId: FindOperator<string[]> } },
    ) => {
      const ids: string[] = opts.where.secretRefId.value;
      return refs.filter((r) => ids.includes(r.secretRefId));
    },
  }) as unknown as EntityManager;

describe('FlowGraphValidator', () => {
  it('returns empty errors for a valid empty graph', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY);
    const graph: FlowGraph = {
      nodes: [],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toEqual([]);
  });

  it('combines structural and referential errors', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'n1',
          type: 'httpRequest',
          position: { x: 0, y: 0 },
          data: {
            method: 'WRONG',
            url: 'http://x',
            apiKey: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual(
      expect.objectContaining({
        code: 'INVALID_FIELD_VALUE',
        fieldName: 'method',
      }),
    );
    expect(errors).toContainEqual(
      expect.objectContaining({
        code: 'SECRET_REF_NOT_FOUND',
        fieldName: 'apiKey',
      }),
    );
  });
});

describe('FlowGraphValidator — component-era', () => {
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
    inputs: [],
    outputs: [
      {
        type: 'HANDLE',
        name: 'out',
        displayName: 'Out',
        handleType: 'TestConn',
      },
    ],
  };
  const CONSUMER: ComponentManifestDTO = {
    componentId: 'test.consumer',
    vendor: 'test',
    name: 'consumer',
    displayName: 'Consumer',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    inputs: [
      {
        type: InputTypeENUM.HANDLE,
        name: 'conn',
        displayName: 'Conn',
        accepts: 'TestConn',
      },
    ],
    outputs: [],
  };
  const TEST_MANIFESTS: ComponentManifestDTO[] = [PRODUCER, CONSUMER];

  it('accepts a component vertex with a known componentId', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY, TEST_MANIFESTS);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'n1',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.producer' },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toEqual([]);
  });

  it('rejects a component vertex with unknown componentId', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY, TEST_MANIFESTS);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'nbad',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'nope.gone' },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual({
      code: 'UNKNOWN_COMPONENT_ID',
      nodeId: 'nbad',
      componentId: 'nope.gone',
    });
  });

  it('accepts a compatible component-to-component edge', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY, TEST_MANIFESTS);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'p',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.producer' },
        },
        {
          id: 'c',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.consumer' },
        },
      ],
      edges: [
        {
          id: 'e1',
          source: 'p',
          target: 'c',
          sourceHandle: 'out',
          targetHandle: 'conn',
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toEqual([]);
  });

  it('rejects a mismatched-handleType edge', async () => {
    const stringProducer: ComponentManifestDTO = {
      ...PRODUCER,
      componentId: 'test.string_producer',
      name: 'string_producer',
      outputs: [
        {
          type: 'HANDLE',
          name: 'out',
          displayName: 'Out',
          handleType: 'OtherConn',
        },
      ],
    };
    const v = new FlowGraphValidator(NODE_REGISTRY, [
      ...TEST_MANIFESTS,
      stringProducer,
    ]);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 's',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.string_producer' },
        },
        {
          id: 'c',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.consumer' },
        },
      ],
      edges: [
        {
          id: 'em',
          source: 's',
          target: 'c',
          sourceHandle: 'out',
          targetHandle: 'conn',
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual({
      code: 'HANDLE_TYPE_MISMATCH',
      edgeId: 'em',
      sourceHandleType: 'OtherConn',
      targetAccepts: ['TestConn'],
    });
  });

  it('rejects an edge whose target input is not type HANDLE', async () => {
    const stringConsumer: ComponentManifestDTO = {
      ...CONSUMER,
      componentId: 'test.string_consumer',
      name: 'string_consumer',
      inputs: [
        { type: InputTypeENUM.STRING, name: 'name', displayName: 'Name' },
      ],
    };
    const v = new FlowGraphValidator(NODE_REGISTRY, [
      ...TEST_MANIFESTS,
      stringConsumer,
    ]);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'p',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.producer' },
        },
        {
          id: 'sc',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.string_consumer' },
        },
      ],
      edges: [
        {
          id: 'enh',
          source: 'p',
          target: 'sc',
          sourceHandle: 'out',
          targetHandle: 'name',
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual({
      code: 'INPUT_NOT_HANDLE',
      edgeId: 'enh',
      targetNodeId: 'sc',
      targetHandle: 'name',
    });
  });

  it('rejects unknown source-output handle name', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY, TEST_MANIFESTS);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'p',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.producer' },
        },
        {
          id: 'c',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.consumer' },
        },
      ],
      edges: [
        {
          id: 'eo',
          source: 'p',
          target: 'c',
          sourceHandle: 'nope',
          targetHandle: 'conn',
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual({
      code: 'UNKNOWN_OUTPUT_HANDLE',
      edgeId: 'eo',
      sourceNodeId: 'p',
      sourceHandle: 'nope',
    });
  });

  it('rejects unknown target-input handle name', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY, TEST_MANIFESTS);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'p',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.producer' },
        },
        {
          id: 'c',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.consumer' },
        },
      ],
      edges: [
        {
          id: 'ei',
          source: 'p',
          target: 'c',
          sourceHandle: 'out',
          targetHandle: 'nope',
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual({
      code: 'UNKNOWN_INPUT_HANDLE',
      edgeId: 'ei',
      targetNodeId: 'c',
      targetHandle: 'nope',
    });
  });

  it('rejects mixed legacy-component edges', async () => {
    const v = new FlowGraphValidator(NODE_REGISTRY, TEST_MANIFESTS);
    const graph: FlowGraph = {
      nodes: [
        {
          id: 'h',
          type: 'httpRequest',
          position: { x: 0, y: 0 },
          data: { method: 'GET', url: 'https://example.com' },
        },
        {
          id: 'c',
          type: COMPONENT_NODE_TYPE,
          position: { x: 0, y: 0 },
          data: { componentId: 'test.consumer' },
        },
      ],
      edges: [{ id: 'em', source: 'h', target: 'c' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const errors = await v.validate(graph, ORG, buildEntityManager([]));
    expect(errors).toContainEqual({ code: 'MIXED_ERA_EDGE', edgeId: 'em' });
  });
});
