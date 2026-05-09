import { Test } from '@nestjs/testing';
import { CostEstimatorController } from './cost-estimator.controller';
import { CostEstimatorService } from './cost-estimator.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import { FlowRunVertexResult } from '@kineticflux/shared-dto/dist/runs/flowRunVertexResult.entity';
import { FlowRun } from '@kineticflux/shared-dto/dist/runs/flowRun.entity';
import { NotFoundException, HttpException } from '@nestjs/common';
import { RunStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/flowRun.enum';

describe('CostEstimatorController', () => {
  let ctrl: CostEstimatorController;
  let svc: { estimate: jest.Mock; computeMissingSampleVertexIds: jest.Mock; propagate: jest.Mock };
  let flowRepo: { findOne: jest.Mock };
  let runRepo: { findOne: jest.Mock };
  let resultRepo: { find: jest.Mock };

  beforeEach(async () => {
    svc = { estimate: jest.fn(), computeMissingSampleVertexIds: jest.fn(), propagate: jest.fn() };
    flowRepo = { findOne: jest.fn() };
    runRepo = { findOne: jest.fn() };
    resultRepo = { find: jest.fn() };

    const module = await Test.createTestingModule({
      controllers: [CostEstimatorController],
      providers: [
        { provide: CostEstimatorService, useValue: svc },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runRepo },
        { provide: getRepositoryToken(FlowRunVertexResult, 'read'), useValue: resultRepo },
      ],
    }).compile();
    ctrl = module.get(CostEstimatorController);
  });

  describe('estimate', () => {
    const flowData = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } as any;

    it('returns service result on happy path', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: [] });
      svc.estimate.mockReturnValue({ perVertex: [], total: { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' }, warnings: [] });
      const r = await ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: {} });
      expect(r.total.expectedUsd).toBe('0.000000');
      // Dedup: controller should run propagate exactly once and pass it to estimate.
      expect(svc.propagate).toHaveBeenCalledTimes(1);
      expect(svc.estimate).toHaveBeenCalledTimes(1);
      expect(svc.estimate).toHaveBeenCalledWith(
        { flowData, sampleSizesByVertexId: {} },
        { outputCharSize: expect.any(Map), missingSampleVertexIds: [] },
      );
    });

    it('throws NotFound for cross-org flow', async () => {
      flowRepo.findOne.mockResolvedValue(null);
      await expect(
        ctrl.estimate('other-org', 'f1', { flowData, sampleSizesByVertexId: {} }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws 422-shaped exception when sample sizes are missing', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: ['v1'] });
      await expect(
        ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: {} }),
      ).rejects.toThrow(HttpException);
      // estimate should NOT be called when sample sizes are missing.
      expect(svc.estimate).not.toHaveBeenCalled();
    });
  });

  describe('getSampleSizes', () => {
    it('returns empty record when no successful run exists', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      runRepo.findOne.mockResolvedValue(null);
      const r = await ctrl.getSampleSizes('o1', 'f1');
      expect(r).toEqual({ sampleSizesByVertexId: {}, sourcedFromRunId: null });
    });

    it('returns sizes from latest successful run vertex outputSummary.size', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      runRepo.findOne.mockResolvedValue({ flowRunId: 'r1' });
      resultRepo.find.mockResolvedValue([
        { vertexId: 'v1', outputSummary: { keys: ['data'], size: 1234 } },
        { vertexId: 'v2', outputSummary: { keys: ['text'], size: 567 } },
        { vertexId: 'v3', outputSummary: null },
      ]);
      const r = await ctrl.getSampleSizes('o1', 'f1');
      expect(r.sourcedFromRunId).toBe('r1');
      expect(r.sampleSizesByVertexId).toEqual({ v1: 1234, v2: 567 });
      // v3 has null outputSummary — excluded.
      expect(r.sampleSizesByVertexId.v3).toBeUndefined();
    });

    it('queries runRepo with status SUCCEEDED filter', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      runRepo.findOne.mockResolvedValue(null);
      await ctrl.getSampleSizes('o1', 'f1');
      const call = runRepo.findOne.mock.calls[0][0];
      expect(call.where.status).toBe(RunStatusENUM.SUCCEEDED);
    });
  });
});
