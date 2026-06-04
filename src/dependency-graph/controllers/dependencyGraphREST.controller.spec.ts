import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NodeTypeENUM } from '@kineticflux/shared-dto';
import type { FlowDependencyEdge } from '@kineticflux/shared-dto/dependency-graph/flowDependencyEdge.entity';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';
import { DependencyGraphRESTController } from './dependencyGraphREST.controller.js';

interface DependencyGraphServiceMock {
  buildOrgAtlas: jest.Mock;
  findInboundEdges: jest.Mock;
  findOutboundEdges: jest.Mock;
  resolveNodeNames: jest.Mock;
  reconcileOrg: jest.Mock;
}

describe('DependencyGraphRESTController', () => {
  let controller: DependencyGraphRESTController;
  let service: DependencyGraphServiceMock;

  beforeEach(async () => {
    service = {
      buildOrgAtlas: jest.fn(),
      findInboundEdges: jest.fn(),
      findOutboundEdges: jest.fn(),
      resolveNodeNames: jest.fn(),
      reconcileOrg: jest.fn(),
    };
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

    it('rejects an unknown nodeType value with a 400 (no blind cast)', async () => {
      await expect(controller.atlas('org-1', 'FLOW,NOT_A_REAL_TYPE', undefined, undefined)).rejects.toBeInstanceOf(BadRequestException);
      expect(service.buildOrgAtlas).not.toHaveBeenCalled();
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
    it('calls findInboundEdges and resolveNodeNames, returns EdgesWithNamesDTO', async () => {
      // Partial fixture — controller only echoes the edge back through result.edges.
      const edge = { flowDependencyEdgeId: 'e1', sourceId: 'flow-1', sourceType: NodeTypeENUM.FLOW, targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE } as unknown as FlowDependencyEdge;
      service.findInboundEdges.mockResolvedValue([edge]);
      service.resolveNodeNames.mockResolvedValue(
        new Map([
          ['ci-1', 'Slack Prod'],
          ['flow-1', 'My Flow'],
        ]),
      );
      const result = await controller.inbound('org-1', NodeTypeENUM.CONNECTOR_INSTANCE, 'ci-1');
      expect(service.findInboundEdges).toHaveBeenCalledWith({ organizationId: 'org-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE, targetId: 'ci-1' });
      expect(service.resolveNodeNames).toHaveBeenCalledWith('org-1', expect.arrayContaining([{ type: NodeTypeENUM.CONNECTOR_INSTANCE, id: 'ci-1' }]));
      expect(result.edges).toEqual([edge]);
      expect(result.nodeNames).toEqual({ 'ci-1': 'Slack Prod', 'flow-1': 'My Flow' });
    });
  });

  describe('GET /outbound', () => {
    it('calls findOutboundEdges and resolveNodeNames, returns EdgesWithNamesDTO', async () => {
      // Partial fixture — controller only echoes the edge back through result.edges.
      const edge = { flowDependencyEdgeId: 'e1', sourceId: 'flow-1', sourceType: NodeTypeENUM.FLOW, targetId: 'ci-1', targetType: NodeTypeENUM.CONNECTOR_INSTANCE } as unknown as FlowDependencyEdge;
      service.findOutboundEdges.mockResolvedValue([edge]);
      service.resolveNodeNames.mockResolvedValue(
        new Map([
          ['flow-1', 'My Flow'],
          ['ci-1', 'Slack Prod'],
        ]),
      );
      const result = await controller.outbound('org-1', NodeTypeENUM.FLOW, 'flow-1');
      expect(service.findOutboundEdges).toHaveBeenCalledWith({ organizationId: 'org-1', sourceType: NodeTypeENUM.FLOW, sourceId: 'flow-1' });
      expect(service.resolveNodeNames).toHaveBeenCalledWith('org-1', expect.arrayContaining([{ type: NodeTypeENUM.FLOW, id: 'flow-1' }]));
      expect(result.edges).toEqual([edge]);
      expect(result.nodeNames).toEqual({ 'flow-1': 'My Flow', 'ci-1': 'Slack Prod' });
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
