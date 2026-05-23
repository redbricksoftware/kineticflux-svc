import { Test } from '@nestjs/testing';
import { NodeTypeENUM } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service';
import { DependencyGraphRESTController } from './dependencyGraphREST.controller';

describe('DependencyGraphRESTController', () => {
  let controller: DependencyGraphRESTController;
  let service: jest.Mocked<DependencyGraphService>;

  beforeEach(async () => {
    service = {
      buildOrgAtlas: jest.fn(),
      findInboundEdges: jest.fn(),
      findOutboundEdges: jest.fn(),
      reconcileOrg: jest.fn(),
    } as never;
    const moduleRef = await Test.createTestingModule({
      controllers: [DependencyGraphRESTController],
      providers: [{ provide: DependencyGraphService, useValue: service }],
    }).compile();
    controller = moduleRef.get(DependencyGraphRESTController);
  });

  describe('GET /atlas', () => {
    it('calls buildOrgAtlas with parsed params', async () => {
      service.buildOrgAtlas.mockResolvedValue({ nodes: [], edges: [], nextCursor: null });
      await controller.atlas('org-1', undefined, undefined, undefined);
      expect(service.buildOrgAtlas).toHaveBeenCalledWith({ organizationId: 'org-1', nodeTypeFilter: undefined, cursor: undefined, limit: 100 });
    });

    it('parses nodeType as comma-separated NodeTypeENUM[]', async () => {
      service.buildOrgAtlas.mockResolvedValue({ nodes: [], edges: [], nextCursor: null });
      await controller.atlas('org-1', 'FLOW,CONNECTOR_INSTANCE', undefined, undefined);
      expect(service.buildOrgAtlas).toHaveBeenCalledWith({
        organizationId: 'org-1',
        nodeTypeFilter: [NodeTypeENUM.FLOW, NodeTypeENUM.CONNECTOR_INSTANCE],
        cursor: undefined,
        limit: 100,
      });
    });

    it('clamps limit to [1, 500]', async () => {
      service.buildOrgAtlas.mockResolvedValue({ nodes: [], edges: [], nextCursor: null });
      await controller.atlas('org-1', undefined, undefined, '9999');
      expect(service.buildOrgAtlas).toHaveBeenCalledWith(expect.objectContaining({ limit: 500 }));
      await controller.atlas('org-1', undefined, undefined, '0');
      expect(service.buildOrgAtlas).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));
    });
  });

  describe('GET /inbound', () => {
    it('calls findInboundEdges with the query params', async () => {
      service.findInboundEdges.mockResolvedValue([]);
      await controller.inbound('org-1', NodeTypeENUM.CONNECTOR_INSTANCE, 'ci-1');
      expect(service.findInboundEdges).toHaveBeenCalledWith({ organizationId: 'org-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE, targetId: 'ci-1' });
    });
  });

  describe('GET /outbound', () => {
    it('calls findOutboundEdges with the query params', async () => {
      service.findOutboundEdges.mockResolvedValue([]);
      await controller.outbound('org-1', NodeTypeENUM.FLOW, 'flow-1');
      expect(service.findOutboundEdges).toHaveBeenCalledWith({ organizationId: 'org-1', sourceType: NodeTypeENUM.FLOW, sourceId: 'flow-1' });
    });
  });

  describe('POST /reconcile', () => {
    it('calls reconcileOrg with orgId', async () => {
      service.reconcileOrg.mockResolvedValue({ flowsScanned: 0, edgesAdded: 0, edgesRemoved: 0, driftDetected: false });
      await controller.reconcile('org-1');
      expect(service.reconcileOrg).toHaveBeenCalledWith('org-1');
    });
  });
});
