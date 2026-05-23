import { NodeTypeENUM } from '@kineticflux/shared-dto';
import { SecretRefController } from './secretRef.controller';
import { SecretRefService } from '../services/secretRef.service';
import { DependencyGraphService } from '../../dependency-graph/services/dependencyGraph.service';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SECRET_REF_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function build() {
  const service = {
    list: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    softDelete: jest.fn(),
  } as unknown as SecretRefService;

  const dependencyGraph = {
    findInboundEdgesFresh: jest.fn().mockResolvedValue([]),
  } as unknown as DependencyGraphService;

  const ctrl = new SecretRefController(service, dependencyGraph);
  return { ctrl, service, dependencyGraph };
}

describe('SecretRefController', () => {
  // ─── dependents ──────────────────────────────────────────────────────────
  describe('GET /:secretRefId/dependents', () => {
    it('maps inbound edges to DependentFlowDTO[]', async () => {
      const { ctrl, dependencyGraph } = build();
      const edges = [
        {
          sourceId: 'flow-1',
          sourceLocation: { vertexId: 'v1', inputName: 'secretRefId', componentName: 'HTTP Request', componentVersion: 1 },
        },
      ];
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue(edges as never);

      const out = await ctrl.dependents(ORG_A, SECRET_REF_ID);

      expect(dependencyGraph.findInboundEdgesFresh).toHaveBeenCalledWith({
        organizationId: ORG_A,
        targetType: NodeTypeENUM.SECRET_REF,
        targetId: SECRET_REF_ID,
        refreshIfOlderThanMs: 5 * 60 * 1000,
      });
      expect(out).toEqual([{ flowId: 'flow-1', vertexId: 'v1', componentName: 'HTTP Request', inputName: 'secretRefId' }]);
    });

    it('returns empty array when no inbound edges exist', async () => {
      const { ctrl, dependencyGraph } = build();
      jest.spyOn(dependencyGraph, 'findInboundEdgesFresh').mockResolvedValue([]);

      const out = await ctrl.dependents(ORG_A, SECRET_REF_ID);

      expect(out).toEqual([]);
    });
  });
});
