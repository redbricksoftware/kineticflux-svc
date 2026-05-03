import { EntityManager, FindOperator } from 'typeorm';
import {
  FlowGraph,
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
